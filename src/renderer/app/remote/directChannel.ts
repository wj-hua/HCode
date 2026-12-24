// 云节点 WebRTC 数据通道。后台协商只建立连接，收到调用方在块边界发出的接管指令后才收发文件。
import { control, DirectDisconnected, DirectInbox, DIRECT_STUN, receiveBlocks, sendBlocks, sendControl,
  type DirectPipe, type Permit } from "../../../shared/directTransfer.js";

export type DirectRequest = (body: object, signal?: AbortSignal) => Promise<unknown>;
export type TransferOptions = {
  request: DirectRequest; permit: Permit; signal: AbortSignal; offset: number;
  stun?: string;
  upload?: File;
  write?: (offset: number, data: Uint8Array<ArrayBuffer>) => Promise<void>;
  progress: (offset: number) => void;
};
export type DirectSession = { run(offset: number): Promise<string | undefined>; close(): void };
const CONNECT_MS = 3000;

/** 非 trickle 协商只交换一次 SDP，限制前台收集耗时，给主机和握手留出时间。 */
async function offerFor(peer: RTCPeerConnection, signal: AbortSignal, background: boolean) {
  const description = await peer.createOffer();
  signal.throwIfAborted();
  await peer.setLocalDescription(description);
  signal.throwIfAborted();
  if (peer.iceGatheringState !== "complete") {
    await new Promise<void>(resolve => {
      const timer = setTimeout(done, background ? 4000 : 1200);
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
  progress(start.offset);
  if (upload) {
    await sendBlocks(pipe, permit.size, start.offset, async (position, length) =>
      new Uint8Array(await upload.slice(position, position + length).arrayBuffer()), progress);
  } else if (write) {
    await receiveBlocks(pipe, permit.size, offset, write);
  } else throw new Error("下载目标不可用");
  const result = await control(pipe);
  if (result.ready !== true || (upload && typeof result.path !== "string")) throw new Error("文件尚未就绪");
  sendControl(pipe, { received: permit.id });
  return result.path as string | undefined;
}

async function negotiate(request: DirectRequest, body: object, peer: RTCPeerConnection, signal: AbortSignal, background: boolean) {
  const offer = await offerFor(peer, signal, background);
  let response: { answer?: unknown; unavailable?: boolean; id?: string };
  try {
    response = await request({ ...body, offer }, signal) as typeof response;
  } catch (error) {
    // fetch 的传输错误没有 HTTP 状态。已收到的权限、协议错误不能当作网络不可用。
    if (error instanceof TypeError) throw new DirectDisconnected("无法连接直连协商服务", { cause: error });
    throw error;
  }
  if (response?.unavailable === true) throw new DirectDisconnected("主机直连暂不可用");
  if (typeof response?.answer !== "string" || /\btyp\s+relay\b/i.test(response.answer)) throw new Error("无效的直连应答");
  await peer.setRemoteDescription({ type: "answer", sdp: response.answer });
  return response.id;
}

/** 3 秒仅限制前台建连。拒绝授权、协议错误和写盘失败不属于可回退的断线。 */
export async function openPipe(request: DirectRequest, parent: AbortSignal, body: object, stun = DIRECT_STUN, background = false) {
  parent.throwIfAborted();
  if (typeof RTCPeerConnection === "undefined") throw new DirectDisconnected("当前浏览器不支持直连");
  const peer = new RTCPeerConnection({ iceServers: stun ? [{ urls: stun }] : [] });
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, parent]);
  const pipe = wirePeer(peer, signal);
  const deadline = setTimeout(() => controller.abort(new DirectDisconnected("直连超时")), background ? 12_000 : CONNECT_MS);
  const close = () => controller.abort();
  // 部分 WebView 的 RTC 异步操作不接收 AbortSignal，关闭 peer 也未必会让未完成调用返回。
  const interrupted = Promise.withResolvers<never>();
  const abort = () => interrupted.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    const id = await Promise.race([negotiate(request, body, peer, signal, background), interrupted.promise]);
    const first = await control(pipe);
    if (typeof first.id !== "string" || (id !== undefined && first.id !== id)) throw new Error("直连会话不匹配");
    return { pipe, close, signal, first, id: first.id };
  } catch (error) {
    const reason = signal.aborted ? signal.reason : error;
    close();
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
  const { pipe, close, signal, first } = await openPipe(request, options.signal, {
    action: "connect", id, offset, ...(relayId ? { probe: true, relayId } : {}),
  }, options.stun, !!relayId);
  if (first.id !== id || !!relayId !== (first.standby === true)) {
    close();
    throw new Error("直连会话不匹配");
  }
  return {
    close,
    async run(position) {
      const renewal = setInterval(() => { void request({ action: "renew", id }, signal).catch(close); }, 25_000);
      try {
        if (relayId) sendControl(pipe, { id, offset: position, relayId });
        return await stream(options, pipe, relayId ? await control(pipe) : first, position);
      } finally { clearInterval(renewal); }
    },
  };
}
