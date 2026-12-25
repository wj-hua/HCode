// 模拟 WebRTC 收发边界，使用真实的会话桥、资源队列、分块校验和提交路径。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DirectDisconnected, DirectInbox, control, sendControl } from "../../../shared/directTransfer";
import { sendBytes, readBytes } from "../../../shared/sessionResources";
import { createRemoteBridge } from "../remoteBridge";
import { preferCloudUpload } from "./sessionClient";
import { openPipe } from "./directChannel";

vi.mock("./directChannel", () => ({ openPipe: vi.fn() }));
const bridge = createRemoteBridge();
const fetchMock = vi.fn();
const projectPath = "/project";
const params = { agent: "codex", sessionKey: "key", projectPath, text: "test", permissionMode: "default",
  images: [{ data: "YWJj", mimeType: "image/png" }] } as const;

function peer() {
  const client = new DirectInbox();
  const host = new DirectInbox();
  const connection = new AbortController();
  vi.mocked(openPipe).mockResolvedValue({
    id: "link", first: { id: "link" }, detail: "100 ms · 候选（本端/主机）IPv6 1/2", signal: connection.signal,
    close: () => { connection.abort(); client.fail(); host.fail(); },
    pipe: { send: data => host.push(data), receive: () => client.receive() },
  });
  return { send: (data: Uint8Array) => client.push(data), receive: () => host.receive(), disconnect: () => client.fail() };
}

beforeEach(() => {
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("RTCPeerConnection", class {});
  vi.stubGlobal("EventSource", class extends EventTarget { close() {} });
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockResolvedValueOnce(Response.json({ ok: true, result: [],
    directFiles: { resources: true, nodeName: "Mac", nodeId: "node" } }));
});
afterEach(() => {
  bridge.disconnect();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it("复用预热通道，区分空结果和断连，授权失败不经中继重读", async () => {
  const host = peer();
  await bridge.connect();
  const first = bridge.invoke("fs:readText", "/project/one");
  const next = bridge.invoke("fs:readText", "/project/two");
  expect((await control(host)).args).toEqual(["/project/one"]);
  const bytes = new TextEncoder().encode("null");
  sendControl(host, { size: bytes.length, type: "application/json" });
  await sendBytes(host, bytes);
  expect(await first).toBeNull();
  expect((await control(host)).args).toEqual(["/project/two"]);
  sendControl(host, { error: "授权已失效" });
  await expect(next).rejects.toThrow("授权已失效");
  expect(fetchMock).toHaveBeenCalledTimes(1);
  host.disconnect();
  fetchMock.mockResolvedValueOnce(Response.json({ ok: true, result: "cloud" }));
  await expect(bridge.invoke("fs:readText", "/project/test")).resolves.toBe("cloud");
  expect(openPipe).toHaveBeenCalledOnce();
});

it("视觉输入只走资源通道，消息回执丢失也不重发", async () => {
  const host = peer();
  await bridge.connect();
  fetchMock.mockRejectedValueOnce(new TypeError("回执丢失"));
  const submission = bridge.invoke("chat:send", { ...params, images: [...params.images] });
  const request = await control(host);
  expect(request).toMatchObject({ op: "vision", sessionKey: "key", projectPath });
  expect(JSON.parse(new TextDecoder().decode(await readBytes(host, request.size)))).toEqual(params.images);
  sendControl(host, { imageRef: "ref" });
  await expect(submission).rejects.toThrow("回执丢失");
  expect(fetchMock).toHaveBeenCalledTimes(2);
  const { images, ...rest } = params;
  expect(JSON.parse(fetchMock.mock.calls[1]![1].body)).toEqual({ channel: "chat:send", args: [rest], imageRef: "ref" });
});

it("插话暂存中断可以带原图回退，取消后不得转发到新的登录", async () => {
  const host = peer();
  await bridge.connect();
  const args = { sessionKey: "key", text: "hello", images: [...params.images] };
  const result = bridge.invoke("chat:steer", args);
  expect((await control(host)).op).toBe("vision");
  fetchMock.mockResolvedValueOnce(Response.json({ ok: true, result: { delivered: true } }));
  host.disconnect();
  await expect(result).resolves.toEqual({ delivered: true });
  expect(JSON.parse(fetchMock.mock.calls[1]![1].body)).toEqual({ channel: "chat:steer", args: [args] });
  const cancelled = bridge.invoke("chat:steer", args);
  bridge.disconnect();
  await expect(cancelled).rejects.toThrow();
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("手动选择普通云上传时同条消息的识图参数仍走原接口", async () => {
  const host = peer();
  await bridge.connect();
  const image = { ...params.images[0] };
  preferCloudUpload(image);
  fetchMock.mockResolvedValueOnce(Response.json({ ok: true, result: { sessionKey: "key" } }));
  const args = { ...params, images: [image] };
  await bridge.invoke("chat:send", args);
  expect(JSON.parse(fetchMock.mock.calls[1]![1].body)).toEqual({ channel: "chat:send", args: [args] });
  host.disconnect();
});

it("追踪资源直连状态，并在断连失败后允许手动 probe 跳过冷却重连", async () => {
  vi.mocked(openPipe).mockRejectedValueOnce(new DirectDisconnected("主机直连暂不可用"));
  await bridge.connect();
  const client = bridge.resources!;
  const phases: string[] = [];
  const unsubscribe = client.subscribe(() => phases.push(client.snapshot().phase));

  await vi.waitFor(() => {
    expect(client.snapshot()).toEqual({ phase: "fallback", detail: "主机直连暂不可用" });
  });

  const host = peer();
  client.probe();
  await vi.waitFor(() => {
    expect(client.snapshot().phase).toBe("connected");
  });
  expect(client.snapshot().detail).toContain("IPv6 1/2");
  expect(phases).toContain("connecting");
  expect(phases).toContain("connected");
  expect(openPipe).toHaveBeenCalledTimes(2);

  unsubscribe();
  host.disconnect();
});

class MockXHR {
  static instances: MockXHR[] = [];
  method = "";
  url = "";
  headers = new Map<string, string>();
  responseType = "";
  timeout = 0;
  status = 200;
  response: unknown = null;
  responseHeaders = new Map<string, string>();
  body: unknown;
  aborted = false;
  upload = {
    onprogress: null as ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null,
    onload: null as (() => void) | null,
  };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  ontimeout: (() => void) | null = null;

  constructor() {
    MockXHR.instances.push(this);
  }
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers.set(name.toLowerCase(), value);
  }
  getResponseHeader(name: string) {
    return this.responseHeaders.get(name.toLowerCase()) ?? null;
  }
  send(body: unknown) {
    this.body = body;
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
}

it("invokeWithProgress 经直连资源通道分块上传图片时回报进度并仅提交一次", async () => {
  const host = peer();
  await bridge.connect();
  const events: Array<{ phase: string; route: string; loaded: number; total: number; cancellable: boolean }> = [];
  fetchMock.mockResolvedValueOnce(Response.json({ ok: true, result: { sessionKey: "key" } }));
  const submission = bridge.invokeWithProgress(
    "chat:send",
    [{ ...params, images: [...params.images] }],
    (progress) => events.push({
      phase: progress.phase,
      route: progress.route,
      loaded: progress.loaded,
      total: progress.total,
      cancellable: progress.cancellable,
    }),
  );
  const request = await control(host);
  expect(request.op).toBe("vision");
  await readBytes(host, request.size);
  sendControl(host, { imageRef: "img-ref-1" });
  await expect(submission).resolves.toEqual({ sessionKey: "key" });
  expect(events.some((e) => e.route === "direct" && e.phase === "uploading")).toBe(true);
  expect(events.at(-1)).toMatchObject({ route: "direct", phase: "processing", cancellable: false });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  host.disconnect();
});

it("invokeWithProgress 走 XHR 云上传时实时汇报进度、上传前可取消、发完后进入主机处理态不可取消", async () => {
  MockXHR.instances = [];
  vi.stubGlobal("XMLHttpRequest", MockXHR);
  await bridge.connect();

  const image = { ...params.images[0] };
  preferCloudUpload(image);

  // 1) 上传未完成前允许取消
  const cancelEvents: string[] = [];
  const cancelController = new AbortController();
  const cancelled = bridge.invokeWithProgress(
    "chat:send",
    [{ ...params, images: [image] }],
    (progress) => cancelEvents.push(`${progress.route}:${progress.phase}:${progress.loaded}/${progress.total}:${progress.cancellable}`),
    cancelController.signal,
  );
  await vi.waitFor(() => expect(MockXHR.instances).toHaveLength(1));
  const xhr1 = MockXHR.instances[0]!;
  xhr1.upload.onprogress?.({ lengthComputable: true, loaded: 50, total: 100 });
  cancelController.abort();
  await expect(cancelled).rejects.toThrow();
  expect(xhr1.aborted).toBe(true);
  expect(cancelEvents).toContain("cloud:uploading:50/100:true");

  // 2) 请求体全部发出后进入 processing，不再响应取消
  const events: Array<{ phase: string; cancellable: boolean; loaded: number; total: number }> = [];
  const lateCancel = new AbortController();
  const pending = bridge.invokeWithProgress(
    "chat:send",
    [{ ...params, images: [image] }],
    (progress) => events.push({ phase: progress.phase, cancellable: progress.cancellable, loaded: progress.loaded, total: progress.total }),
    lateCancel.signal,
  );
  await vi.waitFor(() => expect(MockXHR.instances).toHaveLength(2));
  const xhr2 = MockXHR.instances[1]!;
  xhr2.upload.onprogress?.({ lengthComputable: true, loaded: 80, total: 100 });
  xhr2.upload.onload?.();
  lateCancel.abort();
  expect(xhr2.aborted).toBe(false);
  expect(events.at(-1)).toMatchObject({ phase: "processing", cancellable: false });
  xhr2.status = 200;
  xhr2.response = { ok: true, result: { sessionKey: "key" } };
  xhr2.onload?.();
  await expect(pending).resolves.toEqual({ sessionKey: "key" });
});

it("stageAttachment 与 exchangeBlock 经 XHR 上报分阶段与块内上传进度", async () => {
  MockXHR.instances = [];
  vi.stubGlobal("XMLHttpRequest", MockXHR);
  await bridge.connect();

  const stageEvents: Array<{ phase: string; loaded: number; total: number }> = [];
  const staged = bridge.stageAttachment({ name: "doc.pdf", data: "YWJj" }, (p) => stageEvents.push(p));
  const stageXhr = MockXHR.instances[0]!;
  stageXhr.upload.onprogress?.({ lengthComputable: true, loaded: 40, total: 80 });
  stageXhr.upload.onload?.();
  stageXhr.status = 200;
  stageXhr.response = { ok: true, result: "/tmp/doc.pdf" };
  stageXhr.onload?.();
  await expect(staged).resolves.toBe("/tmp/doc.pdf");
  expect(stageEvents.some((e) => e.phase === "uploading" && e.loaded === 40 && e.total === 80)).toBe(true);
  expect(stageEvents.at(-1)?.phase).toBe("saving");

  const blockEvents: Array<[number, number]> = [];
  const controller = new AbortController();
  const blockPromise = bridge.exchangeBlock(
    { id: "file-1", relayId: "relay-1", offset: 0, data: new Uint8Array([1, 2, 3, 4]) },
    controller.signal,
    (loaded, total) => blockEvents.push([loaded, total]),
  );
  const blockXhr = MockXHR.instances[1]!;
  blockXhr.upload.onprogress?.({ lengthComputable: true, loaded: 2, total: 4 });
  blockXhr.upload.onload?.();
  blockXhr.status = 200;
  blockXhr.responseHeaders.set("content-type", "application/json");
  blockXhr.response = new TextEncoder().encode(JSON.stringify({ ok: true, result: { offset: 4, path: "/tmp/file" } })).buffer;
  blockXhr.onload?.();
  await expect(blockPromise).resolves.toEqual({ offset: 4, path: "/tmp/file" });
  expect(blockEvents).toEqual([[2, 4], [4, 4]]);
});
