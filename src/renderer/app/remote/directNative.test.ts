// 只模拟 WebKit 和网关边界，验证原生选路、首帧与浏览器回退。
import { afterEach, expect, it, vi } from "vitest";
import { openPipe } from "./directChannel";
const offer = "v=0\r\na=candidate:1 1 udp 1 2001:db8::1 9999 typ host\r\n";
const ready = btoa(JSON.stringify({ id: "link", family: "IPv6" }));
function bridge(receive: () => Promise<string>, pathname = "/n/hc_1234567890/") {
  const close = vi.fn();
  const send = vi.fn();
  vi.stubGlobal("location", { pathname });
  vi.stubGlobal("RTCPeerConnection", class { constructor() { throw new Error("browser"); } });
  const postMessage = vi.fn(async ({ op, data }) => {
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
