// 只模拟 WebKit 和网关边界，验证原生选路、首帧与浏览器回退。
import { afterEach, expect, it, vi } from "vitest";
import { DIRECT_BLOCK, packBlock } from "../../../shared/directTransfer.js";
import { openDirect, openPipe } from "./directChannel";
const offer = "v=0\r\na=candidate:1 1 udp 1 2001:db8::1 9999 typ host\r\n";
const ready = btoa(JSON.stringify({ id: "link", family: "IPv6" }));
function bridge(receive: () => Promise<string>, pathname = "/n/hc_1234567890/") {
  const close = vi.fn();
  const send = vi.fn();
  vi.stubGlobal("location", { pathname });
  vi.stubGlobal("RTCPeerConnection", class { constructor() { throw new Error("browser"); } });
  const postMessage = vi.fn(async ({ op, data }): Promise<unknown> => {
    if (op === "offer") return offer;
    if (op === "answer") return true;
    if (op === "receive") return receive();
    if (op === "send") send(data);
    if (op === "close") close();
    return true;
  });
  vi.stubGlobal("webkit", { messageHandlers: { gtoolsHCodeIPv6: { postMessage } } });
  return { postMessage, close, send };
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("使用原生首帧验证会话，发送二进制帧并随父会话退出", async () => {
  const native = bridge(async () => ready);
  const parent = new AbortController();
  const link = await openPipe(async () => ({ id: "link", answer: offer }), parent.signal, {});
  expect(link.family).toBe("IPv6");
  expect(link.detail).toContain("原生 IPv6");
  link.pipe.send(new Uint8Array([1, 2, 3]));
  expect(native.send).toHaveBeenCalledWith("AQID");
  parent.abort();
  link.close();
  expect(native.close).toHaveBeenCalledOnce();
});
it("自建根路径，即使误注入同名桥也只走浏览器", async () => {
  const native = bridge(async () => ready, "/");
  await expect(openPipe(vi.fn(), new AbortController().signal, {})).rejects.toThrow("browser");
  expect(native.postMessage).not.toHaveBeenCalled();
});
it("授权错误和会话错配不得切换路径或二次提交", async () => {
  const native = bridge(async () => ready);
  const request = vi.fn().mockRejectedValueOnce(new Error("denied")).mockResolvedValue({ id: "other", answer: offer });
  await expect(openPipe(request, new AbortController().signal, {})).rejects.toThrow("denied");
  await expect(openPipe(request, new AbortController().signal, {})).rejects.toThrow("会话不匹配");
  expect(native.close).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(2);
});
it("原生首帧超时会关闭原生通道并交还浏览器", async () => {
  vi.useFakeTimers();
  const native = bridge(() => new Promise(() => {}));
  const result = openPipe(async () => ({ answer: offer }), new AbortController().signal, {}).catch(error => error.message);
  await vi.advanceTimersByTimeAsync(3500);
  expect(await result).toBe("browser");
  expect(native.close).toHaveBeenCalledOnce();
});

it.each([
  { batch: true, window: 4, ahead: 2 },
  { batch: true, window: undefined, ahead: 1 },
  { batch: false, window: 4, ahead: 1 },
])("原生上传按两端能力协商批量发送并保留帧内容 %o", async ({ batch, window, ahead }) => {
  const full = new Uint8Array(DIRECT_BLOCK).fill(17);
  const tail = new Uint8Array([21, 22, 23]);
  const upload = new File([full, tail], "upload.bin");
  const packets: Uint8Array[] = [];
  const receipts = [{ id: "link", offset: 0, uploadWindow: window }, { offset: DIRECT_BLOCK },
    { offset: upload.size }, { ready: true, path: "saved" }];
  const depths: number[] = [];
  const native = bridge(async () => ready);
  native.postMessage.mockImplementation(async ({ op, data }) => {
    if (op === "offer") return batch ? { offer, batch: true } : offer;
    if (op === "receive") {
      depths.push(packets.length);
      return btoa(JSON.stringify(receipts.shift()));
    }
    if (op === "sendBlock" || op === "send") packets.push(Buffer.from(data, "base64"));
    return true;
  });
  const progress = vi.fn();
  const session = await openDirect({ request: async () => ({ answer: offer }), signal: new AbortController().signal,
    permit: { id: "link", name: upload.name, size: upload.size }, offset: 0, upload, progress });
  try {
    expect(await session.run(0)).toBe("saved");
    expect(depths[1]).toBe(batch ? ahead : 33);
    expect(progress.mock.calls.flat()).toEqual([0, DIRECT_BLOCK, upload.size]);
    expect(Buffer.concat(packets.slice(0, -1)).equals(Buffer.concat([await packBlock(full), await packBlock(tail)]))).toBe(true);
  } finally { session.close(); }
});

it("原生整块入队期间取消，桥未返回也要及时释放并停止提交", async () => {
  const native = bridge(async () => ready);
  const sending = Promise.withResolvers<void>();
  native.postMessage.mockImplementation(async ({ op }) => {
    if (op === "offer") return { offer, batch: true };
    if (op === "receive") return btoa(JSON.stringify({ id: "link", offset: 0, uploadWindow: 4 }));
    if (op === "sendBlock") {
      sending.resolve();
      return new Promise(() => {});
    }
    return true;
  });
  const controller = new AbortController();
  const progress = vi.fn();
  const session = await openDirect({ request: async () => ({ answer: offer }), signal: controller.signal,
    permit: { id: "link", name: "short", size: 3 }, offset: 0, upload: new File(["abc"], "short"), progress });
  const running = session.run(0).catch(error => error.name);
  await sending.promise;
  controller.abort();
  expect(await Promise.race([running, new Promise(resolve => setTimeout(() => resolve("仍在等待"), 50))])).toBe("AbortError");
  expect(progress.mock.calls.flat()).toEqual([0]);
});
