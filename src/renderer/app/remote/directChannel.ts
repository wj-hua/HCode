// 云节点 WebRTC 数据通道。后台协商只建立连接，收到调用方在块边界发出的接管指令后才收发文件。
import { control, DirectDisconnected, DirectInbox, DIRECT_STUN, UPLOAD_WINDOW, checkOffset, receiveBlocks, sendBlocks, sendControl,
  parseStun, type DirectCapability, type DirectFamily, type DirectPipe, type Permit } from "../../../shared/directTransfer.js";
import { nativeHandler, nativePipe, NativeUnavailable } from "./directNative";
import { acceptAnswer } from "./directIce";
import { DirectDiagnostics } from "./directDiagnostics";

export type DirectRequest = (body: object, signal?: AbortSignal) => Promise<unknown>;
export type StunSource = string | Pick<DirectCapability, "stun" | "stunLookup">;
export type TransferOptions = {
  request: DirectRequest; permit: Permit; signal: AbortSignal; offset: number;
  stun?: StunSource;
  upload?: File;
  write?: (offset: number, data: Uint8Array<ArrayBuffer>) => Promise<void>;
  progress: (offset: number) => void;
};
export type DirectSession = { family?: DirectFamily; run(offset: number): Promise<string | undefined>; close(): void };
const OFFER_MS = 3000;
// 给 SDP 序列化和派发预留时间，查询地址花掉的时间从候选收集阶段扣除。
const DISPATCH_MS = 100;
const CONNECT_MS = 10_000;
const BACKGROUND_MS = 12_000;
const GATHER_MS = 2000;
const BACKGROUND_GATHER_MS = 4000;

/** 新主机允许独立查询默认 STUN。旧主机、自定义地址和停用配置不增加请求。 */
async function iceServers(source: StunSource, request: DirectRequest, signal: AbortSignal) {
  const primary = typeof source === "string" ? source : source.stun ?? DIRECT_STUN;
  if (!primary) return [];
  if (typeof source === "string" || !source.stunLookup || primary !== DIRECT_STUN) return [{ urls: primary }];
  const response = await negotiate(request, { action: "stun" }, signal);
  const { stun, stun6 } = (response ?? {}) as { stun?: unknown; stun6?: unknown };
  if (typeof stun !== "string" || parseStun(stun) !== stun ||
      (stun6 !== undefined && (typeof stun6 !== "string" || !stun6.startsWith("stun:[") || parseStun(stun6) !== stun6))) {
    throw new Error("无效的直连服务地址");
  }
  return stun6 ? [{ urls: stun6 }, { urls: stun }] : [{ urls: stun }];
}

/** 非 trickle 协商只交换一次 SDP，限制前台收集耗时，给主机和握手留出时间。 */
async function offerFor(peer: RTCPeerConnection, signal: AbortSignal, background: boolean, diagnostics: DirectDiagnostics) {
  const description = await peer.createOffer();
  signal.throwIfAborted();
  await peer.setLocalDescription(description);
  signal.throwIfAborted();
  if (peer.iceGatheringState !== "complete") {
    await new Promise<void>(resolve => {
      const remaining = Math.max(0, OFFER_MS - diagnostics.elapsed - DISPATCH_MS);
      const timer = setTimeout(done, background ? BACKGROUND_GATHER_MS : Math.min(remaining, GATHER_MS));
      function done() {
        clearTimeout(timer);
        peer.onicegatheringstatechange = null;
        signal.removeEventListener("abort", done);
        resolve();
      }
      signal.addEventListener("abort", done, { once: true });
      peer.onicegatheringstatechange = () => { if (peer.iceGatheringState === "complete") done(); };
    });
  }
  signal.throwIfAborted();
  const offer = peer.localDescription?.sdp;
  if (!offer || /\btyp\s+relay\b/i.test(offer)) throw new Error("未取得直连候选");
  return offer;
}

function wirePeer(peer: RTCPeerConnection, signal: AbortSignal) {
  const channel = peer.createDataChannel("hcode-file-v1", { ordered: true });
  channel.binaryType = "arraybuffer";
  const inbox = new DirectInbox();
  channel.onmessage = event => {
    if (event.data instanceof ArrayBuffer) inbox.push(new Uint8Array(event.data));
    else inbox.fail(new Error("直传帧格式错误"));
  };
  channel.onerror = channel.onclose = () => inbox.fail();
  peer.onconnectionstatechange = () => {
    if (["disconnected", "failed"].includes(peer.connectionState)) inbox.fail();
  };
  const close = () => { inbox.fail(); peer.close(); };
  signal.addEventListener("abort", close, { once: true });
  return {
    send(data: Uint8Array) {
      signal.throwIfAborted();
      if (channel.readyState !== "open") throw new DirectDisconnected("直连已断开");
      channel.send(data as Uint8Array<ArrayBuffer>);
    },
    receive: () => inbox.receive(),
  };
}

async function stream(options: TransferOptions, pipe: DirectPipe, start: Record<string, unknown>, offset: number) {
  const { permit, progress, upload, write } = options;
  if (start.id !== permit.id || typeof start.offset !== "number") throw new Error("文件许可不匹配");
  if (!upload && start.offset !== offset) throw new Error("下载断点不匹配");
  checkOffset(start.offset, permit.size);
  progress(start.offset);
  if (upload) {
    await sendBlocks(pipe, permit.size, start.offset, async (position, length) =>
      new Uint8Array(await upload.slice(position, position + length).arrayBuffer()), progress, start.uploadWindow === UPLOAD_WINDOW ? UPLOAD_WINDOW : 1);
  } else if (write) {
    await receiveBlocks(pipe, permit.size, offset, write);
  } else throw new Error("下载目标不可用");
  const result = await control(pipe);
  if (result.ready !== true || (upload && typeof result.path !== "string")) throw new Error("文件尚未就绪");
  sendControl(pipe, { received: permit.id });
  return result.path as string | undefined;
}

/** 只在网关请求边界归一网络错误，授权和协议错误交给上层处理。 */
async function negotiate(request: DirectRequest, body: object, signal: AbortSignal) {
  try {
    const response = await request(body, signal);
    signal.throwIfAborted();
    return response;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof TypeError) throw new DirectDisconnected("无法连接直连协商服务", { cause: error });
    throw error;
  }
}

async function requestAnswer(request: DirectRequest, body: object, signal: AbortSignal) {
  const response = await negotiate(request, body, signal) as { answer?: unknown; unavailable?: boolean; id?: string };
  if (response?.unavailable === true) throw new DirectDisconnected("主机直连暂不可用");
  if (typeof response?.answer !== "string" || /\btyp\s+relay\b/i.test(response.answer)) throw new Error("无效的直连应答");
  return { id: response.id, sdp: response.answer };
}

/** 前台准备最多 3 秒，发出协商后总计最多 10 秒。首个控制帧验证通过才算建连。 */
export async function openPipe(request: DirectRequest, parent: AbortSignal, body: object, stun: StunSource = DIRECT_STUN, background = false) {
  const handler = nativeHandler();
  const start = performance.now();
  if (handler) {
    try {
      return await attempt(request, parent, body, stun, background, 0, handler);
    } catch (error) {
      parent.throwIfAborted();
      if (!(error instanceof NativeUnavailable)) throw error;
    }
  }
  return attempt(request, parent, body, stun, background, handler ? performance.now() - start : 0);
}

/** 只在建连阶段换通道，原生和浏览器共用一个总期限，首帧后不重复提交操作。 */
async function attempt(request: DirectRequest, parent: AbortSignal, body: object, stun: StunSource,
  background: boolean, elapsed: number, handler?: ReturnType<typeof nativeHandler>) {
  parent.throwIfAborted();
  if (typeof RTCPeerConnection === "undefined") throw new DirectDisconnected("当前浏览器不支持直连");
  const diagnostics = new DirectDiagnostics();
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, parent]);
  const timeout = () => controller.abort(new DirectDisconnected("直连超时"));
  const budget = (background ? BACKGROUND_MS : CONNECT_MS) - elapsed;
  if (budget <= 0) throw new DirectDisconnected("直连超时");
  let deadline = setTimeout(timeout, background ? budget : Math.min(budget, OFFER_MS));
  const close = () => controller.abort();
  // 部分 WebView 的 RTC 异步操作不接收 AbortSignal，关闭 peer 也未必会让未完成调用返回。
  const interrupted = Promise.withResolvers<never>();
  const abort = () => interrupted.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    const prepare = async () => {
      if (handler) {
        const native = nativePipe(handler, controller, signal, "action" in body && body.action === "connect");
        return { ...native, offer: await native.prepare(), complete: true, explicitV6: false };
      }
      const servers = await iceServers(stun, request, signal);
      signal.throwIfAborted();
      const peer = new RTCPeerConnection({ iceServers: servers });
      const pipe = wirePeer(peer, signal);
      const offer = await offerFor(peer, signal, background, diagnostics);
      return { pipe, offer, complete: peer.iceGatheringState === "complete",
        explicitV6: servers.some(server => server.urls.startsWith("stun:[")),
        accept: (sdp: string) => acceptAnswer(peer, sdp, diagnostics.canTryBoth, pipe, signal) };
    };
    const { pipe, offer, complete, explicitV6, accept } = await Promise.race([prepare(), interrupted.promise]);
    signal.throwIfAborted();
    diagnostics.sent(offer, complete, explicitV6);
    // 单次交换要给主机收集候选和跨网握手留时间，不能在每个阶段重新获得完整预算。
    if (!background) {
      clearTimeout(deadline);
      deadline = setTimeout(timeout, budget - diagnostics.elapsed);
    }
    const { id, sdp } = await Promise.race([requestAnswer(request, { ...body, offer }, signal), interrupted.promise]);
    signal.throwIfAborted();
    diagnostics.answered(sdp);
    const first = await Promise.race([accept(sdp), interrupted.promise]);
    signal.throwIfAborted();
    if (typeof first.id !== "string" || (id !== undefined && first.id !== id)) throw new Error("直连会话不匹配");
    const family: DirectFamily | undefined = first.family === "IPv6" || first.family === "IPv4" ? first.family : undefined;
    const path = handler ? "GTools 原生 IPv6 · " : elapsed ? "原生未连通，已回退 WebRTC · " : "";
    return { pipe, close, signal, first, id: first.id, detail: path + diagnostics.summary(), ...(family && { family }) };
  } catch (error) {
    const reason = signal.aborted ? signal.reason : error;
    close();
    if (reason instanceof NativeUnavailable) throw reason;
    if (!parent.aborted && reason instanceof DirectDisconnected) {
      throw new DirectDisconnected(reason.message + " · " + diagnostics.failure(), { cause: reason });
    }
    throw reason;
  } finally {
    signal.removeEventListener("abort", abort);
    clearTimeout(deadline);
  }
}

/** 大文件占用独立通道，继续校验文件许可与后台接管状态。 */
export async function openDirect(options: TransferOptions, relayId?: string): Promise<DirectSession> {
  const { request, permit, offset } = options;
  const id = permit.id;
  const { pipe, close, signal, first, family } = await openPipe(request, options.signal, {
    action: "connect", id, offset, ...(relayId ? { probe: true, relayId } : {}),
  }, options.stun, !!relayId);
  if (first.id !== id || !!relayId !== (first.standby === true)) {
    close();
    throw new Error("直连会话不匹配");
  }
  return {
    close, family,
    async run(position) {
      const renewal = setInterval(() => { void request({ action: "renew", id }, signal).catch(close); }, 25_000);
      try {
        if (relayId) sendControl(pipe, { id, offset: position, relayId });
        return await stream(options, pipe, relayId ? await control(pipe) : first, position);
      } finally { clearInterval(renewal); }
    },
  };
}
