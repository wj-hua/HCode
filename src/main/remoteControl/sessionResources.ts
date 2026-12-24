// 每个云页面复用一条授权的 WebRTC 通道，按顺序处理只读资源及视觉输入。通道不能执行对话或审批操作。
import { randomUUID } from "node:crypto";
import { AUTO_RELAY_LIMIT, control, sendControl, type DirectPipe } from "../../shared/directTransfer.js";
import { readBytes, RESOURCE_LIMIT, RESOURCE_READS, sendBytes, type ResourceReply } from "../../shared/sessionResources.js";
import type { ImageInput } from "../../shared/types.js";
import { RemoteReferenceNotFound } from "./signedReference.js";
import { openPeer } from "./directPeer.js";

type Owner = { sid: string; nodeId: string };
type Link = Owner & { peer: ReturnType<typeof openPeer>; expires: number };
type Command = Record<string, unknown>;
type Readers = {
  dispatch(channel: string, args: unknown[], session: string): Promise<unknown>;
  resource(command: Command, session: string): Promise<ResourceReply>;
};
type Staged = Owner & { channel: string; sessionKey: string; projectPath?: string; images: ImageInput[]; expires: number };
const LEASE_MS = 65_000;

function isImage(value: unknown): value is ImageInput {
  if (!value || typeof value !== "object") return false;
  const { mimeType, name, data } = value as Partial<ImageInput>;
  return typeof mimeType === "string" && /^image\/(png|jpeg|webp|gif|avif)$/i.test(mimeType) &&
    (name === undefined || typeof name === "string") && typeof data === "string" &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(data) && Buffer.byteLength(data, "base64") <= AUTO_RELAY_LIMIT;
}

export class VisionStaging {
  private readonly pending = new Map<string, Staged>();

  /** 暂存只产生短期一次性引用，不提交任务。 */
  save(owner: Owner, channel: unknown, params: Command, images: unknown) {
    const { sessionKey, projectPath } = params;
    if ((channel !== "chat:send" && channel !== "chat:steer") || typeof sessionKey !== "string" || !sessionKey ||
        (channel === "chat:send" && typeof projectPath !== "string") ||
        !Array.isArray(images) || !images.length || !images.every(isImage)) throw new Error("视觉输入格式无效");
    this.expire();
    if (this.pending.size >= 8) throw new Error("待发送的图片过多，请稍后重试");
    const id = randomUUID();
    this.pending.set(id, { sid: owner.sid, nodeId: owner.nodeId, channel, sessionKey,
      projectPath: typeof projectPath === "string" ? projectPath : undefined, images, expires: Date.now() + LEASE_MS });
    return id;
  }

  take(owner: Owner, id: unknown, channel: string, params: Command) {
    const item = typeof id === "string" && this.pending.get(id);
    if (!item || typeof id !== "string" || item.sid !== owner.sid || item.nodeId !== owner.nodeId ||
        item.expires <= Date.now() || item.channel !== channel || item.sessionKey !== params.sessionKey ||
        item.projectPath !== params.projectPath || params.images !== undefined) throw new Error("图片引用无效，请重新发送");
    this.pending.delete(id);
    return item.images;
  }

  expire() {
    for (const [id, item] of this.pending) if (item.expires <= Date.now()) this.pending.delete(id);
  }

  clear(sid?: string) {
    for (const [id, item] of this.pending) if (!sid || sid === item.sid) this.pending.delete(id);
  }
}

/** 复用原远程策略，绝不把客户端传来的任意 IPC 调用转交主进程。 */
export async function readResource(command: Command, owner: Owner, readers: Readers): Promise<ResourceReply> {
  if (command.op === "media" || command.op === "html") return readers.resource(command, owner.sid);
  const { channel, args } = command;
  if (command.op !== "read" || typeof channel !== "string" || !RESOURCE_READS.has(channel) || !Array.isArray(args)) {
    throw new Error("不支持该资源操作");
  }
  const result = await readers.dispatch(channel, args, owner.sid);
  return { type: "application/json", bytes: Buffer.from(JSON.stringify(result)) };
}

export class SessionResources {
  readonly images = new VisionStaging();
  private readonly links = new Map<string, Link>();
  private readonly timer = setInterval(() => this.expire(), 5000).unref();

  constructor(private readonly readers: Readers, private readonly valid: (owner: Owner) => boolean) {}

  /** 仅网关校验过的当前登录能发起协商、续租。 */
  async request(owner: Owner, body: Command, binary: string, stun?: string) {
    if (!this.valid(owner)) throw new Error("云登录已过期");
    if (body.action === "resources") {
      if (typeof body.offer !== "string") throw new Error("缺少协商参数");
      if (this.links.size >= 6) return { unavailable: true };
      const peer = openPeer(binary, body.offer, stun);
      const id = randomUUID();
      const link = { ...owner, peer, expires: Date.now() + LEASE_MS };
      this.links.set(id, link);
      const answer = Promise.withResolvers<string>();
      void this.serve(id, link, answer.resolve).catch(() => {
        // 协商前失败通知 HTTP 请求方，已连接的读者由通道关闭唤醒。
        answer.resolve("");
      }).finally(() => this.drop(id));
      const sdp = await answer.promise;
      return sdp ? { answer: sdp, id } : { unavailable: true };
    }
    const link = typeof body.id === "string" && this.links.get(body.id);
    if (!link || link.sid !== owner.sid || link.nodeId !== owner.nodeId || link.expires <= Date.now()) throw new Error("资源会话已失效");
    if (body.action === "renewResources") link.expires = Date.now() + LEASE_MS;
    else throw new Error("无效的资源请求");
    return {};
  }

  private async serve(id: string, link: Link, answer: (value: string) => void) {
    const { peer } = link;
    answer(new TextDecoder().decode(await peer.receive()));
    if (new TextDecoder().decode(await peer.receive()) !== "open") throw new Error("连接未就绪");
    const authorize = () => {
      if (this.links.get(id) !== link || !this.valid(link) || link.expires <= Date.now()) throw new Error("云授权已失效");
    };
    authorize();
    sendControl(peer, { id });
    while (this.links.has(id)) {
      const command = await control(peer, 90_000);
      authorize();
      if (command.op === "vision") {
        await this.stage(command, link, peer, authorize);
        continue;
      }
      let result: ResourceReply;
      try {
        result = await readResource(command, link, this.readers);
        if (result.bytes.length > RESOURCE_LIMIT) throw new Error("文件超出在线预览上限");
      } catch (error) {
        const message = error instanceof Error && !("code" in error) ? error.message : "资源读取失败";
        sendControl(peer, { error: message.slice(0, 256), missing: error instanceof RemoteReferenceNotFound });
        continue;
      }
      authorize();
      sendControl(peer, { size: result.bytes.length, type: result.type });
      await sendBytes(peer, result.bytes);
    }
  }

  private async stage(command: Command, owner: Owner, pipe: DirectPipe, authorize: () => void) {
    const data = await readBytes(pipe, command.size);
    authorize();
    try {
      const images: unknown = JSON.parse(new TextDecoder().decode(data));
      const imageRef = this.images.save(owner, command.channel, command, images);
      sendControl(pipe, { imageRef });
    } catch (error) {
      sendControl(pipe, { error: error instanceof SyntaxError ? "无效的图片数据" : "图片暂存失败，请检查格式和大小" });
    }
  }

  private drop(id: string) {
    this.links.get(id)?.peer.close();
    this.links.delete(id);
  }

  private expire() {
    this.images.expire();
    for (const [id, link] of this.links) if (link.expires <= Date.now() || !this.valid(link)) this.drop(id);
  }

  revoke(sid?: string) {
    this.images.clear(sid);
    for (const [id, link] of this.links) if (!sid || sid === link.sid) this.drop(id);
  }

  close() { clearInterval(this.timer); this.revoke(); }
}
