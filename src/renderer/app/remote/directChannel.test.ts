// 建连上限覆盖浏览器本地 WebRTC 调用，不能只依赖 fetch 支持中止。
import { afterEach, expect, it, vi } from "vitest";
import { DIRECT_STUN, DirectDisconnected } from "../../../shared/directTransfer.js";
import { openDirect, openPipe } from "./directChannel";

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
  expect(await Promise.race([result, Promise.resolve("仍未返回")])).toBe("直连超时 · 准备协商 · 3000 ms");
  expect(close).toHaveBeenCalledOnce();
  expect(request).not.toHaveBeenCalled();
});

it.each([
  ["旧主机未下发时用默认服务", undefined, [{ urls: DIRECT_STUN }]],
  ["使用主机下发的服务", "stun:203.0.113.8:3478", [{ urls: "stun:203.0.113.8:3478" }]],
  ["双栈分别提供两条 STUN 地址", { stun: DIRECT_STUN, stunLookup: true as const },
    [{ urls: "stun:[2001:db8::1]:3478" }, { urls: "stun:192.0.2.1:3478" }]],
  ["旧主机仅下发单个服务", { stun: DIRECT_STUN }, [{ urls: DIRECT_STUN }]],
  ["主机停用时不查询任何服务", "", []],
])("STUN %s", async (_name, stun, iceServers) => {
  const created = vi.fn();
  const lookup = vi.fn(async () => ({ stun: "stun:192.0.2.1:3478", stun6: "stun:[2001:db8::1]:3478" }));
  vi.stubGlobal("RTCPeerConnection", class {
    constructor(config: unknown) { created(config); }
    close() {}
    createDataChannel() { return {}; }
    async createOffer() { throw new Error("到此为止"); }
  });
  await expect(openDirect({
    signal: new AbortController().signal, permit: { id: "file", name: "test", size: 1 },
    offset: 0, stun, request: lookup, progress: vi.fn(),
  })).rejects.toThrow("到此为止");
  expect(lookup).toHaveBeenCalledTimes(iceServers.length === 2 ? 1 : 0);
  expect(created).toHaveBeenCalledWith({ iceServers });
});

// 不启动真实网卡，只控制浏览器和信令边界。首帧仍走正式二进制协议。
function slowPeer(gathering = false) {
  const close = vi.fn();
  const channel = { onmessage: null as null | ((event: { data: ArrayBuffer }) => void) };
  const remote = vi.fn();
  const add = vi.fn(async (_candidate: RTCIceCandidateInit) => {});
  const local = "a=candidate:1 1 udp 1 private-name.local 1234 typ host\r\n" +
    "a=candidate:2 1 udp 1 192.0.2.1 1234 typ srflx raddr 0.0.0.0 rport 0\r\n";
  const answer = "a=candidate:2 1 udp 1 2001:db8::1 1234 typ host\r\na=candidate:2 2 udp 1 2001:db8::1 1234 typ host\r\na=ice-pwd:private-password\r\n";
  vi.stubGlobal("RTCPeerConnection", class {
    close = close;
    iceGatheringState = gathering ? "gathering" : "complete";
    localDescription = { sdp: local };
    createDataChannel() { return channel; }
    async createOffer() { return this.localDescription; }
    async setLocalDescription() {}
    setRemoteDescription = remote;
    addIceCandidate = add;
  });
  const ready = (family?: string) => channel.onmessage?.({ data: new TextEncoder().encode(JSON.stringify({ id: "link", family })).buffer });
  return { close, ready, remote, answer, add };
}

it("跨网首帧超过 3 秒仍可直连，摘要仅含两端候选统计和耗时", async () => {
  vi.useFakeTimers();
  const peer = slowPeer();
  const result = openPipe(async () => ({ answer: peer.answer }), new AbortController().signal, {});
  const outcome = expect(result).resolves.toMatchObject({ id: "link" });
  await vi.advanceTimersByTimeAsync(4200);
  peer.ready();
  await outcome;
  const link = await result;
  expect(link.detail).toContain("4200 ms");
  expect(link.detail).toContain("IPv6 0/1");
  expect(link.detail).toContain("mDNS 1/0");
  expect(link.detail).toContain("IPv4 映射 1/0");
  expect(link.detail).not.toMatch(/private|db8|1234|192\.0/);
  link.close();
  expect(peer.close).toHaveBeenCalledOnce();
});

it("首帧未到时 10 秒停止，指出已收到主机应答且不泄露 SDP", async () => {
  vi.useFakeTimers();
  const peer = slowPeer();
  const result = openPipe(async () => ({ answer: peer.answer }), new AbortController().signal, {}).catch(error => error);
  await vi.advanceTimersByTimeAsync(9999);
  expect(peer.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  const error = await result;
  expect(error).toBeInstanceOf(DirectDisconnected);
  expect(error.message).toMatch(/直连超时.*等待通道.*10000 ms.*IPv6 0\/1/);
  expect(error.message).not.toMatch(/private|db8|1234/);
  expect(peer.close).toHaveBeenCalledOnce();
});

it("取消后不应用迟到的应答，授权失败也不变成中继条件", async () => {
  const peer = slowPeer();
  const pending = Promise.withResolvers<object>();
  const requested = Promise.withResolvers<void>();
  const parent = new AbortController();
  const result = openPipe(() => { requested.resolve(); return pending.promise; }, parent.signal, {});
  await requested.promise;
  parent.abort();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  pending.resolve({ answer: peer.answer });
  await Promise.resolve();
  expect(peer.remote).not.toHaveBeenCalled();
  const denied = new Error("无权访问");
  await expect(openPipe(async () => { throw denied; }, new AbortController().signal, {})).rejects.toBe(denied);
});

it("收集时间计入同一总预算，前台和后台均只发一次请求", async () => {
  vi.useFakeTimers();
  for (const [background, gather, total] of [[false, 2000, 10000], [true, 4000, 12000]] as const) {
    const peer = slowPeer(true);
    const request = vi.fn(() => new Promise(() => {}));
    const result = openPipe(request, new AbortController().signal, {}, "", background).catch(error => error);
    await vi.advanceTimersByTimeAsync(gather - 1);
    expect(request).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(total - gather - 1);
    expect(peer.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect((await result).message).toBe("直连超时 · 等待主机应答 · " + total + " ms");
    expect(peer.close).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
  }
});

it("双栈查询后收集未结束也在前台准备截止前提交已有 mDNS 候选", async () => {
  vi.useFakeTimers();
  const peer = slowPeer(true);
  const request = vi.fn(async (body: { action?: string }) => {
    if (body.action === "stun") {
      await new Promise(resolve => setTimeout(resolve, 1400));
      return { stun: DIRECT_STUN };
    }
    return { answer: peer.answer };
  });
  const result = openPipe(request, new AbortController().signal, { action: "resources" },
    { stunLookup: true, stun: DIRECT_STUN }).catch(error => error);
  await vi.advanceTimersByTimeAsync(2999);
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1]?.[0]).toMatchObject({ action: "resources", offer: expect.stringContaining(".local") });
  await vi.advanceTimersByTimeAsync(7001);
  expect((await result).message).toContain("等待通道 · 10000 ms");
});

it("地址准备不接受中继地址，登录授权失败原样上报", async () => {
  const source = { stunLookup: true as const };
  const created = vi.fn();
  vi.stubGlobal("RTCPeerConnection", created);
  const signal = new AbortController().signal;
  await expect(openPipe(async () => ({ stun: DIRECT_STUN, stun6: "turn:bad.example" }), signal, {}, source))
    .rejects.toThrow("无效的直连服务地址");
  const denied = new Error("需要登录");
  await expect(openPipe(async () => { throw denied; }, signal, {}, source)).rejects.toBe(denied);
  expect(created).not.toHaveBeenCalled();
});

function dualAnswer(ipv6: string) {
  return "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:data\r\n" +
    "a=candidate:1 1 udp 1 192.0.2.5 4567 typ host\r\n" + ipv6 + "a=end-of-candidates\r\n";
}

it("mDNS 可能隐藏 IPv6，先交付 IPv6 再补 IPv4，显示主机实际选中的地址族", async () => {
  vi.useFakeTimers();
  const peer = slowPeer();
  const request = vi.fn(async () => ({ answer: dualAnswer(peer.answer) }));
  const pending = openPipe(request, new AbortController().signal, {});
  await vi.advanceTimersByTimeAsync(249);
  const initial = peer.remote.mock.calls[0]![0].sdp;
  expect(initial).toContain("2001:db8");
  expect(initial).not.toMatch(/192\.0|end-of-candidates/);
  expect(peer.add).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(peer.add.mock.calls[0]?.[0]).toMatchObject({ candidate: expect.stringMatching(/^candidate:.*192\.0/), sdpMLineIndex: 0 });
  expect(peer.add.mock.calls.at(-1)?.[0]).toMatchObject({ candidate: "" });
  peer.ready("IPv4");
  const link = await pending;
  expect(link.family).toBe("IPv4");
  expect(link.detail).toContain("IPv6 0/1");
  expect(link.detail).toContain("隐藏");
  expect(request).toHaveBeenCalledOnce();
  link.close();
});

it("IPv6 先连通无需等 IPv4，关闭后不再投递候选", async () => {
  vi.useFakeTimers();
  const peer = slowPeer();
  const pending = openPipe(async () => ({ answer: dualAnswer(peer.answer) }), new AbortController().signal, {});
  await vi.advanceTimersByTimeAsync(20);
  peer.ready("IPv6");
  await vi.advanceTimersByTimeAsync(1);
  const link = await pending;
  expect(link.family).toBe("IPv6");
  link.close();
  await vi.advanceTimersByTimeAsync(300);
  expect(peer.add).not.toHaveBeenCalled();
});

it("IPv4 单栈立即应用完整应答，旧主机或未知地址族不猜测路径", async () => {
  vi.useFakeTimers();
  const peer = slowPeer();
  const answer = dualAnswer("");
  const pending = openPipe(async () => ({ answer }), new AbortController().signal, {});
  await vi.advanceTimersByTimeAsync(1);
  expect(peer.remote).toHaveBeenCalledWith({ type: "answer", sdp: answer });
  peer.ready("192.0.2.1");
  const link = await pending;
  expect(link.family).toBeUndefined();
  expect(link.detail).not.toContain("192.0.2.1");
  link.close();
});

it("错开探测时取消，释放连接且不再补交候选", async () => {
  vi.useFakeTimers();
  const peer = slowPeer();
  const controller = new AbortController();
  const pending = openPipe(async () => ({ answer: dualAnswer(peer.answer) }), controller.signal, {});
  await vi.advanceTimersByTimeAsync(200);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  await vi.advanceTimersByTimeAsync(100);
  expect(peer.add).not.toHaveBeenCalled();
  expect(peer.close).toHaveBeenCalledOnce();
});

it("补交 IPv4 失败会关闭当前会话并按直连断开处理", async () => {
  vi.useFakeTimers();
  const peer = slowPeer();
  peer.add.mockRejectedValueOnce(new DOMException("no private data", "OperationError"));
  const pending = openPipe(async () => ({ answer: dualAnswer(peer.answer) }), new AbortController().signal, {});
  const failure = expect(pending).rejects.toThrow(/补充 IPv4 候选失败/);
  await vi.advanceTimersByTimeAsync(250);
  await failure;
  expect(peer.close).toHaveBeenCalledOnce();
});
