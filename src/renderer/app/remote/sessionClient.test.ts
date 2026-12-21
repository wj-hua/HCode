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
    id: "link", first: { id: "link" }, signal: connection.signal,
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
  expect(phases).toContain("connecting");
  expect(phases).toContain("connected");
  expect(openPipe).toHaveBeenCalledTimes(2);

  unsubscribe();
  host.disconnect();
});
