// 云会话小资源复用有序通道。只重选读取和暂存的传输路径，消息提交始终由远程桥执行一次。
import { AUTO_RELAY_LIMIT, control, DirectDisconnected, sendControl, type DirectFamily, type DirectPipe } from "../../../shared/directTransfer.js";
import { readBytes, sendBytes, RESOURCE_LIMIT, type ResourceReply } from "../../../shared/sessionResources.js";
import { openPipe, type DirectRequest, type StunSource } from "./directChannel";

type Link = Awaited<ReturnType<typeof openPipe>>;
export type DirectLinkPhase = "idle" | "connecting" | "connected" | "fallback" | "unsupported";
export interface DirectLinkState {
  phase: DirectLinkPhase;
  family?: DirectFamily;
  detail?: string;
}

export interface VisionUploadProgress {
  phase: "connecting" | "uploading" | "processing";
  loaded: number;
  total: number;
  cancellable: boolean;
}

class ResourceError extends Error {}
export class MissingResource extends ResourceError {}
// 识图参数按消息整体提交。保留用户手动选择的普通云上传，不把传输偏好写入历史或 IPC。
const cloudImages = new WeakSet<object>();
export function preferCloudUpload(image: object) { cloudImages.add(image); }

const IDLE_MS = 60_000;
const COOLDOWN_MS = 15_000;

async function reply(pipe: DirectPipe) {
  const header = await control(pipe);
  if (typeof header.error === "string") {
    if (header.missing === true) throw new MissingResource(header.error);
    throw new ResourceError(header.error);
  }
  return header;
}

export class ResourceClient {
  private link?: Link;
  private tail = Promise.resolve();
  private retryAt = 0;
  private idle?: ReturnType<typeof setTimeout>;
  private readonly listeners = new Set<() => void>();
  private state: DirectLinkState;

  constructor(private readonly request: DirectRequest, private readonly signal: AbortSignal, private readonly stun?: StunSource) {
    this.state = typeof RTCPeerConnection === "undefined"
      ? { phase: "unsupported", detail: "当前浏览器不支持设备直连" }
      : { phase: "idle" };
    signal.addEventListener("abort", () => this.reset("idle"), { once: true });
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  snapshot = (): DirectLinkState => this.state;

  private setState(next: DirectLinkState) {
    if (this.state.phase === next.phase && this.state.detail === next.detail && this.state.family === next.family) return;
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  private reset(phase: "idle" | "fallback" = "idle", detail?: string) {
    clearTimeout(this.idle);
    const previous = this.link;
    this.link = undefined;
    previous?.close();
    if (this.state.phase !== "unsupported") {
      this.setState(detail ? { phase, detail } : { phase });
    }
  }

  private async connect() {
    if (this.link && !this.link.signal.aborted) return this.link;
    if (typeof RTCPeerConnection === "undefined") {
      this.setState({ phase: "unsupported", detail: "当前浏览器不支持设备直连" });
      throw new DirectDisconnected("当前浏览器不支持直连");
    }
    this.setState({ phase: "connecting" });
    const link = await openPipe(this.request, this.signal, { action: "resources" }, this.stun);
    link.signal.throwIfAborted();
    this.link = link;
    this.setState({ phase: "connected", detail: link.detail, family: link.family });
    const renewal = setInterval(() => {
      void this.request({ action: "renewResources", id: link.id }, link.signal).catch(link.close);
    }, 25_000);
    link.signal.addEventListener("abort", () => {
      clearInterval(renewal);
      // 外部断连或续租失败会直接中止 link.signal；主动 reset 时已先清空 this.link。
      if (this.link === link) {
        clearTimeout(this.idle);
        this.link = undefined;
        if (!this.signal.aborted) {
          this.setState({ phase: "fallback", detail: "直连已断开，将回退云中继" });
        }
      }
    }, { once: true });
    return link;
  }

  /** 同一时间只允许一个读者。取消排队请求不影响其他读者，已经开始的帧必须读完或关掉整条连接。 */
  private enqueue<Result>(work: (pipe: DirectPipe) => Promise<Result>, signal?: AbortSignal) {
    const task = this.tail.then(async () => {
      this.signal.throwIfAborted();
      signal?.throwIfAborted();
      if (Date.now() < this.retryAt) return;
      clearTimeout(this.idle);
      try {
        const link = await this.connect();
        if (signal?.aborted) return;
        const result = await work(link.pipe);
        this.signal.throwIfAborted();
        return result;
      } catch (error) {
        this.signal.throwIfAborted();
        if (error instanceof ResourceError) throw error;
        const isDisconnect = error instanceof DirectDisconnected ||
          (error instanceof DOMException && ["NetworkError", "OperationError", "InvalidStateError", "AbortError"].includes(error.name));
        this.reset(
          isDisconnect ? "fallback" : "idle",
          isDisconnect && error instanceof Error && error.message ? error.message : undefined,
        );
        signal?.throwIfAborted();
        if (!isDisconnect) throw error;
        this.retryAt = Date.now() + COOLDOWN_MS;
      } finally {
        if (this.link) this.idle = setTimeout(() => this.reset("idle"), IDLE_MS);
      }
    });
    this.tail = task.then(() => {}, () => {});
    return task;
  }

  /** 登录后预热。协商异常留给实际读取处理，不阻塞消息和审批。 */
  warm() {
    void this.enqueue(async () => true).catch(() => {
      if (!this.signal.aborted) console.warn("会话资源预连接失败");
    });
  }

  /** 用户在通道面板手动重测直连时跳过冷却并立即尝试建连。 */
  probe() {
    if (this.state.phase === "unsupported") return;
    this.retryAt = 0;
    this.warm();
  }

  private receive(command: object, signal?: AbortSignal) {
    return this.enqueue(async pipe => {
      sendControl(pipe, command);
      const header = await reply(pipe);
      if (typeof header.type !== "string") throw new Error("无效的资源类型");
      return { type: header.type, bytes: await readBytes(pipe, header.size) };
    }, signal);
  }

  asset(op: "media" | "html", ref: string, thumbnail = false, signal?: AbortSignal): Promise<ResourceReply | undefined> {
    return this.receive({ op, ref, thumbnail }, signal);
  }

  async read(channel: string, args: unknown[], signal?: AbortSignal) {
    const result = await this.receive({ op: "read", channel, args }, signal);
    signal?.throwIfAborted();
    if (!result) return;
    if (result.type !== "application/json") throw new Error("无效的预览响应");
    return { value: JSON.parse(new TextDecoder().decode(result.bytes)) as unknown };
  }

  /** 图片和指令分离，只有取得一次性引用才从原始参数中移除图片。 */
  async vision(
    channel: string,
    args: unknown[],
    signal?: AbortSignal,
    onProgress?: (progress: VisionUploadProgress) => void,
  ) {
    if (channel !== "chat:send" && channel !== "chat:steer") return;
    const params = args[0] as Record<string, unknown> | undefined;
    if (!params || !Array.isArray(params.images) || !params.images.length) return;
    const { images, ...rest } = params;
    if (images.some(image => cloudImages.has(image))) return;
    const bytes = new TextEncoder().encode(JSON.stringify(images));
    if (bytes.length > RESOURCE_LIMIT) throw new Error("图片过大，请分批发送");
    if (!this.link || this.link.signal.aborted) {
      onProgress?.({ phase: "connecting", loaded: 0, total: bytes.length, cancellable: true });
    }
    const staged = await this.enqueue(async pipe => {
      onProgress?.({ phase: "uploading", loaded: 0, total: bytes.length, cancellable: true });
      sendControl(pipe, { op: "vision", channel, sessionKey: rest.sessionKey, projectPath: rest.projectPath, size: bytes.length });
      await sendBytes(pipe, bytes, (sent) => {
        const done = sent >= bytes.length;
        onProgress?.({ phase: done ? "processing" : "uploading", loaded: sent, total: bytes.length, cancellable: !done });
      });
      const { imageRef } = await reply(pipe);
      if (typeof imageRef !== "string" || !imageRef) throw new Error("未取得图片引用");
      return { args: [rest], imageRef };
    }, signal);
    if (!staged && images.some(image => image.data.replace(/=+$/, "").length * 3 >= (AUTO_RELAY_LIMIT + 1) * 4)) {
      throw new Error("超出自动中继上限，请作为文件发送");
    }
    return staged;
  }
}
