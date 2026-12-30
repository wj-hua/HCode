// 云节点直传协调器。许可只对当前节点和 HCode 登录有效，生命周期独立于普通附件与 SSH。
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { AUTO_RELAY_LIMIT, UPLOAD_WINDOW, type RelayBlock, checkOffset, control, DirectDisconnected, resolveStun, sendControl, waitForUploadStop, type DirectCapability } from "../../shared/directTransfer.js";
import type { RemoteControlSettings } from "../../shared/types.js";
import type { RemotePolicyContext } from "./policy.js";
import { openPeer, readOpenFamily } from "./directPeer.js";
import { discardPartial, prepareTarget, relayTarget, transferTarget, type Target } from "./directStorage.js";

type Owner = { nodeId: string; sid: string };
type Peer = ReturnType<typeof openPeer>;
type Ticket = Owner & {
  target: Target; expires: number; peer?: Peer; active?: Promise<void>; lease: number;
  relayId?: string; writing?: Promise<unknown>; generation: number;
};
const RETAIN = 30 * 60_000;
const LEASE = 65_000;

export function directCapability(config: RemoteControlSettings, trusted: boolean, binary?: string): DirectCapability | undefined {
  if (config.mode !== "cloud" || !config.enabled || !config.cloudNodeId || !trusted || !binary || !existsSync(binary)) return;
  return { nodeId: config.cloudNodeId, nodeName: config.cloudNodeName || "Mac", relay: true, resources: true,
    stun: resolveStun(config.directStun), stunLookup: config.directStun?.trim() ? undefined : true };
}

export class DirectFiles {
  private readonly entries = new Map<string, Ticket>();
  private readonly timer = setInterval(() => this.expire(), 5000).unref();
  private pending = 0;
  private closed = false;

  constructor(private readonly policy: RemotePolicyContext, private readonly valid: (owner: Owner) => boolean) {}

  /** 只有当前云登录可签发、续租、重连或回收该许可。请求体不接受文件正文。 */
  async request(owner: Owner, body: Record<string, unknown>, binary: string, stun?: string): Promise<Record<string, unknown>> {
    if (this.closed || !this.valid(owner)) throw new Error("云登录已失效");
    if (body.action === "prepare") return this.prepare(owner, body);
    const entry = this.ticket(owner, body.id);
    if (body.action === "cancel") {
      await this.drop(entry);
      return {};
    }
    this.authorize(entry);
    if (body.action === "renew" && entry.peer) {
      entry.lease = Date.now() + LEASE;
      return {};
    }
    if (body.action === "relay") return this.relay(entry, body);
    if (body.action !== "connect" || typeof body.offer !== "string") throw new Error("直传操作无效");
    const probe = body.probe === true;
    if (probe && (!entry.relayId || entry.relayId !== body.relayId)) throw new Error("中继会话已失效");
    const offset = this.offset(entry.target, body.offset);
    await this.switchChannel(entry, probe);
    if ([...this.entries.values()].filter(item => item.peer).length >= 4) return { unavailable: true };
    return this.connect(entry, openPeer(binary, body.offer, stun, !!entry.target.destination), offset, probe);
  }

  private ticket(owner: Owner, id: unknown) {
    const entry = typeof id === "string" && this.entries.get(id);
    if (!entry || entry.nodeId !== owner.nodeId || entry.sid !== owner.sid) throw new Error("直传许可无效，请重新选择文件");
    return entry;
  }

  private offset(target: Target, supplied: unknown) {
    const offset = target.destination ? target.offset : supplied;
    if (typeof offset !== "number") throw new Error("下载断点无效");
    checkOffset(offset, target.size);
    return offset;
  }

  /** 只有后台探测可以保留当前中继，切换写入者必须先等上一个块结束。 */
  private async switchChannel(entry: Ticket, probe: boolean) {
    const generation = ++entry.generation;
    if (!probe) entry.relayId = undefined;
    entry.peer?.close();
    await entry.active;
    if (!probe) await entry.writing;
    this.authorize(entry);
    if (generation !== entry.generation) throw new Error("通道已切换");
  }

  private async relay(entry: Ticket, body: Record<string, unknown>) {
    const target = entry.target;
    if (target.size > AUTO_RELAY_LIMIT && body.confirmed !== true) throw new Error("大文件使用云中继前需要确认");
    await this.switchChannel(entry, false);
    const offset = this.offset(target, body.offset);
    entry.relayId = randomUUID();
    entry.expires = Date.now() + RETAIN;
    return { relayId: entry.relayId, offset, path: target.complete ? target.destination : undefined };
  }

  /** 每块复验原登录、节点、项目与本轮中继许可，防止迟到的请求覆盖新通道。 */
  async block(owner: Owner, body: { id: unknown; relayId: unknown; offset: number; data: RelayBlock["data"] }) {
    const entry = this.ticket(owner, body.id);
    const validate = () => {
      this.authorize(entry);
      if (!entry.relayId || entry.relayId !== body.relayId) throw new Error("中继会话已失效");
    };
    validate();
    checkOffset(body.offset, entry.target.size);
    if (entry.writing) throw new Error("上一块尚未完成");
    const work = relayTarget(entry.target, body.offset, body.data, validate);
    // 失败返回给原请求，切换和清理只等待文件句柄释放。
    entry.writing = work.then(() => undefined, () => undefined);
    try {
      const result = await work;
      validate();
      entry.expires = Date.now() + RETAIN;
      return result;
    } finally { entry.writing = undefined; }
  }

  private async connect(entry: Ticket, peer: Peer, offset: number, probe: boolean) {
    entry.peer = peer;
    entry.lease = Date.now() + LEASE;
    const answer = Promise.withResolvers<string>();
    entry.active = this.run(entry, peer, offset, answer.resolve, probe).catch(error => {
      // 协商前报错交给 HTTP，通道建立后的文件错误只发送分类，不向对端泄露本机路径。
      if (error instanceof Error && !(error instanceof DirectDisconnected)) {
        console.warn("云直传未完成", "code" in error ? error.code : error.name);
      }
      answer.resolve("");
    }).finally(() => {
      peer.close();
      entry.peer = undefined;
    });
    const sdp = await answer.promise;
    return sdp ? { answer: sdp } : { unavailable: true };
  }

  private async prepare(owner: Owner, body: Record<string, unknown>) {
    const project = body.project;
    if (typeof project !== "string" || !this.policy.projectPaths().includes(project)) throw new Error("需要已添加的项目");
    if (this.entries.size + this.pending >= 16) throw new Error("直传任务过多，请移除未使用的任务");
    this.pending++;
    try {
      const target = await prepareTarget(body, project, this.policy.attachmentsDir);
      if (this.closed || !this.valid(owner)) {
        await discardPartial(target);
        throw new Error("登录已失效");
      }
      this.entries.set(target.id, { ...owner, target, expires: Date.now() + RETAIN, lease: 0, generation: 0 });
      return { id: target.id, name: target.name, size: target.size, relay: true };
    } finally { this.pending--; }
  }

  private authorize(entry: Ticket) {
    if (this.entries.get(entry.target.id) !== entry || !this.valid(entry) || Date.now() > entry.expires ||
        !this.policy.projectPaths().includes(entry.target.project)) throw new Error("直传权限已失效");
  }

  /** 先返回协商应答，再在同一条已验证的数据通道收发文件和就绪回执。 */
  private async run(entry: Ticket, peer: Peer, offset: number, answer: (value: string) => void, probe: boolean) {
    const target = entry.target;
    answer(new TextDecoder().decode(await peer.receive()));
    const family = await readOpenFamily(peer);
    this.authorize(entry);
    if (probe) {
      sendControl(peer, { standby: true, id: target.id, family });
      const resume = await control(peer);
      if (resume.id !== target.id || !entry.relayId || resume.relayId !== entry.relayId || entry.writing) {
        throw new Error("切换时中继断点无效");
      }
      this.authorize(entry);
      offset = this.offset(target, resume.offset);
      entry.relayId = undefined;
    }
    // 旧网页忽略新增字段。后台接管与首次连接都在最终断点确定后声明窗口。
    const uploadWindow = target.destination ? UPLOAD_WINDOW : undefined;
    sendControl(peer, { offset: target.destination ? target.offset : offset, id: target.id, family, uploadWindow });
    try {
      if (!target.complete) await transferTarget(target, peer, offset, () => {
        this.authorize(entry);
        if (Date.now() > entry.lease) throw new Error("云授权未续期");
        entry.expires = Date.now() + RETAIN;
      });
    } catch (error) {
      if (peer.connected() && !(error instanceof DirectDisconnected)) {
        sendControl(peer, { failed: true });
        // 等待客户端确认或关闭，让错误帧有机会通过本机适配器发出。
        if (target.destination) await waitForUploadStop(peer);
        else await control(peer);
      }
      throw error;
    }
    this.authorize(entry);
    sendControl(peer, { ready: true, path: target.destination });
    if ((await control(peer)).received !== target.id) throw new Error("文件回执不匹配");
  }

  private async drop(entry: Ticket) {
    this.entries.delete(entry.target.id);
    entry.peer?.close();
    await entry.active;
    await entry.writing;
    await discardPartial(entry.target);
  }

  private expire(sid?: string) {
    for (const entry of this.entries.values()) {
      if (sid && sid !== entry.sid) continue;
      if (this.closed || sid || !this.valid(entry) || Date.now() > entry.expires) {
        void this.drop(entry).catch(() => console.warn("直传临时文件清理失败"));
      } else if (Date.now() > entry.lease) entry.peer?.close();
    }
  }

  /** 临时网络切换只中断通道，重连仍须通过网关、原节点和同一登录才能续传。 */
  suspend() {
    for (const entry of this.entries.values()) {
      entry.generation++;
      entry.relayId = undefined;
      entry.peer?.close();
    }
  }

  revoke(sid: string) { this.expire(sid); }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    this.expire();
  }
}
