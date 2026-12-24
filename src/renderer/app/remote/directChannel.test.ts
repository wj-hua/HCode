// 建连上限覆盖浏览器本地 WebRTC 调用，不能只依赖 fetch 支持中止。
import { afterEach, expect, it, vi } from "vitest";
import { DIRECT_STUN } from "../../../shared/directTransfer.js";
import { openDirect } from "./directChannel";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("浏览器卡在创建 offer 时也在 3 秒截止，关闭通道且不发迟到的协商", async () => {
  vi.useFakeTimers();
  const close = vi.fn();
  const request = vi.fn();
  vi.stubGlobal("RTCPeerConnection", class {
    close = close;
    createDataChannel() { return {}; }
    createOffer() { return new Promise(() => {}); }
  });
  const result = openDirect({
    signal: new AbortController().signal, permit: { id: "file", name: "test", size: 1 },
    offset: 0, request, progress: vi.fn(),
  }).catch(error => error.name === "Error" ? error.message : error.name);
  await vi.advanceTimersByTimeAsync(2999);
  expect(close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await Promise.race([result, Promise.resolve("仍未返回")])).toBe("直连超时");
  expect(close).toHaveBeenCalledOnce();
  expect(request).not.toHaveBeenCalled();
});

it.each([
  ["旧主机未下发时用默认服务", undefined, [{ urls: DIRECT_STUN }]],
  ["使用主机下发的服务", "stun:203.0.113.8:3478", [{ urls: "stun:203.0.113.8:3478" }]],
  ["主机停用时不查询任何服务", "", []],
])("STUN %s", async (_name, stun, iceServers) => {
  const created = vi.fn();
  vi.stubGlobal("RTCPeerConnection", class {
    constructor(config: unknown) { created(config); }
    close() {}
    createDataChannel() { return {}; }
    async createOffer() { throw new Error("到此为止"); }
  });
  await expect(openDirect({
    signal: new AbortController().signal, permit: { id: "file", name: "test", size: 1 },
    offset: 0, stun, request: vi.fn(), progress: vi.fn(),
  })).rejects.toThrow("到此为止");
  expect(created).toHaveBeenCalledWith({ iceServers });
});
