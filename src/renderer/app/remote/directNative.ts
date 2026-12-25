// 仅供 GTools iOS 云节点 WebView 接入物理 IPv6。登录、文件许可、摘要校验和云中继仍由原流程负责。
import { control, DirectDisconnected, type DirectPipe } from "../../../shared/directTransfer.js";

type Command = { op: "offer" | "answer" | "send" | "receive" | "close"; id: string; data?: string };
type Handler = { postMessage(command: Command): Promise<unknown> };
const NATIVE_OPEN_MS = 2500;
const CREATE_MS = 800;
const READ_MS = 25000;
const MAX_BASE64_FRAME = 21848;

/** 原生层还会校验页面来源、主框架和已配对节点。旧入口不探测。 */
export function nativeHandler() {
  if (typeof location === "undefined" || !/^\/n\/hc_[a-z0-9]{10}\/$/.test(location.pathname)) return;
  const host = globalThis as typeof globalThis & { webkit?: { messageHandlers?: { gtoolsHCodeIPv6?: Handler } } };
  return host.webkit?.messageHandlers?.gtoolsHCodeIPv6;
}

/** 仅原生通道在首帧之前不可用时允许改用 WebRTC。业务拒绝和调用方取消必须向上传递。 */
export class NativeUnavailable extends DirectDisconnected {}

/** 每次独立持有原生句柄，关闭时中止待收帧。发送顺序由 WebKit 和原生串行队列保证。 */
export function nativePipe(handler: Handler, controller: AbortController, signal: AbortSignal) {
  const id = crypto.randomUUID();
  const post = (op: Command["op"], data?: string) =>
    handler.postMessage(data === undefined ? { op, id } : { op, id, data });
  const close = () => { void post("close").catch(() => { /* 页面已销毁时由原生统一释放 */ }); };
  signal.addEventListener("abort", close, { once: true });

  async function call(op: Command["op"], data?: string) {
    signal.throwIfAborted();
    try {
      const value = await post(op, data);
      signal.throwIfAborted();
      return value;
    } catch (error) {
      signal.throwIfAborted();
      throw new NativeUnavailable("原生 IPv6 通道不可用", { cause: error });
    }
  }

  const pipe: DirectPipe = {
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
        const offer = await call("offer");
        if (typeof offer !== "string" || !offer) throw new NativeUnavailable("无原生 IPv6");
        return offer;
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
