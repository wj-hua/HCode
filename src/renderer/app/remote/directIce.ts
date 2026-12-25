// HCode 单数据通道的双栈选路。网络上仍只交换一次 SDP，在浏览器内部错开两族候选的投递。
import { control, DirectDisconnected, type DirectPipe } from "../../../shared/directTransfer.js";

const IPV6_HEAD_START_MS = 250;
const IPV4_CANDIDATE = /^a=candidate:\S+\s+\d+\s+udp\s+\d+\s+\d+(?:\.\d+){3}\s+/i;

/** 只处理单一数据媒体段。结束标志必须晚于所有候选，否则 WebKit 可能拒收补入的 IPv4。 */
function stageAnswer(sdp: string) {
  const lines = sdp.split(/\r?\n/);
  const media = lines.filter(line => line.startsWith("m="));
  if (media.length !== 1 || !media[0]?.startsWith("m=application ")) return;
  const candidates = lines.filter(line => IPV4_CANDIDATE.test(line)).map(line => line.slice(2));
  if (!candidates.length) return;
  if (lines.includes("a=end-of-candidates")) candidates.push("");
  const initial = lines.filter(line => !IPV4_CANDIDATE.test(line) && line !== "a=end-of-candidates");
  return { initial: initial.join("\r\n"), candidates };
}

/** 支持增量候选时让 IPv6 先发检查，首帧已到则立即返回。连接资格仍由 ICE 和控制帧共同确认。 */
export async function acceptAnswer(peer: RTCPeerConnection, sdp: string, dualStack: boolean, pipe: DirectPipe, signal: AbortSignal) {
  const staged = dualStack && typeof peer.addIceCandidate === "function" ? stageAnswer(sdp) : undefined;
  await peer.setRemoteDescription({ type: "answer", sdp: staged?.initial ?? sdp });
  signal.throwIfAborted();
  const first = control(pipe);
  if (!staged) return first;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const fallback = new Promise<void>(resolve => { timer = setTimeout(resolve, IPV6_HEAD_START_MS); });
  try {
    const early = await Promise.race([first, fallback]);
    if (early) return early;
    // 异步 WebRTC 实现可能迟迟不完成 addIceCandidate，不能让它阻塞已经到达的首帧。
    const supplement = async () => {
      for (const candidate of staged.candidates) {
        signal.throwIfAborted();
        await peer.addIceCandidate({ candidate, sdpMLineIndex: 0 });
      }
      return first;
    };
    return await Promise.race([first, supplement()]);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof DOMException && error.name === "OperationError") {
      throw new DirectDisconnected("补充 IPv4 候选失败", { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
