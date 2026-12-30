// 仅供 GTools iOS 云节点 WebView 接入物理 IPv6。登录、文件许可、摘要校验和云中继仍由原流程负责。
import { control, DirectDisconnected, type DirectPipe } from "../../../shared/directTransfer.js";

type Command = { op: "offer" | "answer" | "send" | "sendBlock" | "receive" | "close"; id: string; data?: string; batch?: true };
type Handler = { postMessage(command: Command): Promise<unknown> };
const NATIVE_OPEN_MS = 2500;
const CREATE_MS = 800;
const READ_MS = 25000;
const MAX_BASE64_FRAME = 21848;
const ENCODE_SLICE = 16 * 1024;

/** 旧 WebKit 没有 TypedArray 的 Base64 方法，整块展开会超过 JS 参数个数限制。 */
function encodeBlock(packet: Uint8Array) {
  const bytes = packet as Uint8Array & { toBase64?: () => string };
  if (bytes.toBase64) return bytes.toBase64();
  const parts: string[] = [];
  for (let start = 0; start < bytes.length; start += ENCODE_SLICE) {
    parts.push(String.fromCharCode(...bytes.subarray(start, start + ENCODE_SLICE)));
  }
  return btoa(parts.join(""));
}

/** 原生层还会校验页面来源、主框架和已配对节点。旧入口不探测。 */
export function nativeHandler() {
  if (typeof location === "undefined" || !/^\/n\/hc_[a-z0-9]{10}\/$/.test(location.pathname)) return;
  const host = globalThis as typeof globalThis & { webkit?: { messageHandlers?: { gtoolsHCodeIPv6?: Handler } } };
  return host.webkit?.messageHandlers?.gtoolsHCodeIPv6;
}

/** 仅原生通道在首帧之前不可用时允许改用 WebRTC。业务拒绝和调用方取消必须向上传递。 */
export class NativeUnavailable extends DirectDisconnected {}

/** 每次独立持有原生句柄，关闭时中止待收帧。发送顺序由 WebKit 和原生串行队列保证。 */
export function nativePipe(handler: Handler, controller: AbortController, signal: AbortSignal, fileSession: boolean) {
  const id = crypto.randomUUID();
  function post(op: Command["op"], data?: string) {
    if (op === "offer" && fileSession) return handler.postMessage({ op, id, batch: true });
    return handler.postMessage(data === undefined ? { op, id } : { op, id, data });
  }
  const close = () => { void post("close").catch(() => { /* 页面已销毁时由原生统一释放 */ }); };
  signal.addEventListener("abort", close, { once: true });

  async function call(op: Command["op"], data?: string) {
    signal.throwIfAborted();
    // WebKit 销毁页面后可能不再回调。取消与超时都必须结束当前等待，以便恢复同一任务。
    const interrupted = Promise.withResolvers<never>();
    const abort = () => interrupted.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    try {
      const value = await Promise.race([post(op, data), interrupted.promise]);
      signal.throwIfAborted();
      return value;
    } catch (error) {
      signal.throwIfAborted();
      throw new NativeUnavailable("原生 IPv6 通道不可用", { cause: error });
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  // Swift 只在接受整块后回复，接收端写盘确认仍由数据通道单独返回。
  async function sendBlock(packet: Uint8Array<ArrayBuffer>) {
    signal.throwIfAborted();
    const timer = setTimeout(() => controller.abort(new DirectDisconnected("原生直连写入超时")), READ_MS);
    try {
      if (await call("sendBlock", encodeBlock(packet)) !== true) throw new DirectDisconnected("原生直连写入失败");
    } finally { clearTimeout(timer); }
  }

  const pipe: DirectPipe = {
    singleBlock: true,
    send(bytes) {
      signal.throwIfAborted();
      void call("send", btoa(String.fromCharCode(...bytes))).then(ok => {
        if (ok !== true) controller.abort(new DirectDisconnected("原生直连写入失败"));
      }, error => controller.abort(error));
    },
    async receive(timeout = READ_MS) {
      const timer = setTimeout(() => controller.abort(new DirectDisconnected("原生直连读取超时")), timeout);
      try {
        const value = await call("receive");
        if (typeof value !== "string" || !value || value.length > MAX_BASE64_FRAME) throw new Error("无效的原生数据帧");
        return Uint8Array.from(atob(value), character => character.charCodeAt(0));
      } finally { clearTimeout(timer); }
    },
  };
  return {
    pipe,
    async prepare() {
      const timer = setTimeout(() => controller.abort(new NativeUnavailable("原生 IPv6 准备超时")), CREATE_MS);
      try {
        // 旧原生桥忽略 batch 请求并返回字符串，只能容纳一个块。
        const result = await call("offer");
        if (typeof result === "string" && result) return result;
        if (!fileSession || !result || typeof result !== "object" || !("batch" in result) || result.batch !== true ||
            !("offer" in result) || typeof result.offer !== "string" || !result.offer) {
          throw new NativeUnavailable("无原生 IPv6");
        }
        pipe.sendBlock = sendBlock;
        pipe.singleBlock = false;
        return result.offer;
      } finally { clearTimeout(timer); }
    },
    async accept(sdp: string) {
      const timer = setTimeout(() => controller.abort(new NativeUnavailable("原生 IPv6 未连通")), NATIVE_OPEN_MS);
      try {
        if (await call("answer", sdp) !== true) throw new NativeUnavailable("主机无可用 IPv6");
        return await control(pipe);
      } finally { clearTimeout(timer); }
    },
  };
}
