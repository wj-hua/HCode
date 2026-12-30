// GWorkLoop 授权只在主进程内存中存活。每次启用独占一个监听器、令牌、去重集合和次数上限。
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { MAX_INFERENCE_LIMIT, type InferenceGrant, type InferenceStatus } from "../../shared/inference.js";
import type { ChannelStore } from "../agents/api/channels.js";
import { classify } from "./classify.js";
import { failure, requestSchema, type Probe } from "./protocol.js";
import { listenPrivate } from "./socket.js";
import { issueToken, matchesToken } from "../util/localCredential.js";

const configSchema = z.strictObject({
  selection: z.string().min(1).max(230),
  limit: z.int().min(1).max(MAX_INFERENCE_LIMIT),
});

interface Authorization {
  status: InferenceStatus;
  token: string;
  model: string;
  used: Set<string>;
  busy: boolean;
  close: () => void;
}

export class InferenceHost {
  private active?: Authorization;
  private generation = 0;
  constructor(private readonly channels: Pick<ChannelStore, "resolve">, private readonly root = "/tmp") {}

  /** 状态读取绝不重新交付令牌。 */
  status(): InferenceStatus | null {
    return this.active ? { ...this.active.status } : null;
  }

  /** 保存当前渠道（含更换密钥）或退出时同步失效，正在启动的旧监听器也不能转为有效。 */
  revoke(channelId?: string) {
    if (channelId !== undefined && this.active && !this.active.status.selection.startsWith(channelId + "/")) return;
    this.generation++;
    const previous = this.active;
    this.active = undefined;
    previous?.close();
  }

  /** 每次显式授权轮换路径和 256 位随机令牌。失败不会恢复上一次授权。 */
  async enable(input: unknown): Promise<InferenceGrant> {
    this.revoke();
    const generation = this.generation;
    const config = configSchema.safeParse(input);
    if (!config.success) throw new Error("请选择模型并检查授权次数");
    try {
      const { selection, limit } = config.data;
      const { model } = this.channels.resolve(selection);
      const revision = randomUUID();
      const token = issueToken();
      const listener = await listenPrivate(this.root,
        (raw, signal) => this.dispatch(revision, raw, signal),
        () => { if (generation === this.generation) this.revoke(); });
      if (generation !== this.generation) {
        listener.close();
        throw new Error("授权已变更");
      }
      const status = { selection, limit, remaining: limit, revision, socket: listener.socket };
      this.active = { status, token, model, used: new Set(), busy: false, close: listener.close };
      return { ...status, token };
    } catch {
      throw new Error("无法启用推理，请检查本机渠道和 Unix socket 权限");
    }
  }

  private async dispatch(revision: string, raw: unknown, signal: AbortSignal) {
    const parsed = requestSchema.safeParse(raw);
    if (!parsed.success) return failure("invalid_request");
    const auth = this.active;
    const input = parsed.data;
    if (!auth || auth.status.revision !== revision || !matchesToken(input.token, auth.token)) return failure("unauthorized");
    if (input.op !== "run") {
      return { ok: true, version: 1, profile: "gworkloop", revision, model: auth.model,
        purpose: "classify", remaining: auth.status.remaining };
    }
    if (input.revision !== revision) return failure("unauthorized");
    return this.run(auth, input.request, signal);
  }

  /** 首次 await 前完成去重与扣减，已发起的调用无论成功、取消或失败都占一次。 */
  private async run(auth: Authorization, request: Probe, signal: AbortSignal) {
    const id = request.requestId.toLowerCase();
    if (auth.used.has(id)) return failure("duplicate");
    if (auth.busy) return failure("busy");
    if (!auth.status.remaining) return failure("budget");
    const route = this.channels.resolve(auth.status.selection);
    if (route.model !== auth.model) return failure("unavailable");
    auth.used.add(id);
    auth.status.remaining--;
    auth.busy = true;
    const start = performance.now();
    try {
      const response = await classify(route, request, signal);
      if (this.active !== auth || signal.aborted) return failure("cancelled");
      if (!response.ok) return response;
      return { ...response, version: 1, requestId: request.requestId, revision: auth.status.revision,
        model: auth.model, elapsedMs: Math.round(performance.now() - start) };
    } finally {
      auth.busy = false;
    }
  }
}
