// 每次协商创建一个受限的本机 WebRTC 子进程。仅通过匿名管道交换长度前缀帧，不开放本机文件服务。
import { spawn } from "node:child_process";
import { DirectInbox, DIRECT_STUN, type DirectFamily, type DirectPipe } from "../../shared/directTransfer.js";

/** 只允许一个数据通道媒体段，禁止媒体采集和中继候选。 */
export function checkOffer(offer: unknown): asserts offer is string {
  if (typeof offer !== "string" || offer.length > 48 * 1024 || !offer.startsWith("v=0") ||
      !/^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel\s*$/m.test(offer) ||
      offer.match(/^m=/gm)?.length !== 1 || /\btyp\s+relay\b/i.test(offer)) throw new Error("无效的直连协商");
}

/** 兼容旧组件的无地址族就绪帧。只允许选路枚举进入已授权的控制帧。 */
export async function readOpenFamily(peer: Pick<DirectPipe, "receive">): Promise<DirectFamily | undefined> {
  const frame = new TextDecoder().decode(await peer.receive());
  switch (frame) {
    case "open:IPv6": return "IPv6";
    case "open:IPv4": return "IPv4";
    case "open": return undefined;
    default: throw new Error("直连尚未建立");
  }
}

export function openPeer(binary: string, offer: string, stun = DIRECT_STUN, upload = false) {
  checkOffer(offer);
  const inbox = new DirectInbox(upload);
  const child = spawn(binary, [], { stdio: ["pipe", "pipe", "ignore"], env: {} });
  let buffered = Buffer.alloc(0);
  const close = () => {
    inbox.fail();
    if (!child.killed && child.exitCode === null) child.kill();
  };
  child.on("error", close);
  child.on("close", close);
  child.stdin.on("error", close);
  child.stdout.on("error", close);
  child.stdout.on("data", (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= 4) {
      const length = buffered.readUInt32BE();
      if (!length || length > 65536) return close();
      if (buffered.length < 4 + length) break;
      inbox.push(buffered.subarray(4, 4 + length));
      buffered = buffered.subarray(4 + length);
    }
  });
  const send = (frame: Uint8Array) => {
    if (!child.stdin.writable || child.killed) throw new Error("直连进程已关闭");
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(frame.length);
    child.stdin.write(prefix);
    child.stdin.write(frame);
  };
  send(Buffer.from(JSON.stringify({ offer, stun })));
  return { close, send, connected: () => !child.killed && child.stdin.writable, receive: (timeout?: number) => inbox.receive(timeout) };
}
