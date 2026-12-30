// GWorkLoop 授权只在主进程内存中存活。每次启用独占监听器、令牌和去重集合，绑定所选模型与推理强度。
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { modelConfig } from "../../shared/apiChannels.js";
import {
  INFERENCE_SOURCES, isCliAnalysisModel, isWorkLoopEffort, type InferenceConfig, type InferenceGrant, type InferenceStatus,
} from "../../shared/inference.js";
import type { ChannelStore } from "../agents/api/channels.js";
import { cliRoute, type CliRoute, type CliRuntime } from "./cli.js";
import { classify } from "./classify.js";
import { failure, requestSchema, type Probe } from "./protocol.js";
import { listenPrivate } from "./socket.js";
import { issueToken, matchesToken } from "../util/localCredential.js";

const configSchema = z.strictObject({
  selection: z.string().min(1).max(230),
  source: z.enum(Object.keys(INFERENCE_SOURCES) as InferenceStatus["source"][]),
  effort: z.string().min(1).optional(),
});

interface Authorization {
  status: InferenceStatus;
  token: string;
  model: string;
  cli?: CliRoute;
  used: Set<string>;
  busy: boolean;
  cancelled: AbortController;
  close: () => void;
}

export class InferenceHost {
  private active?: Authorization;
  private generation = 0;
  constructor(private readonly channels: Pick<ChannelStore, "resolve">, private readonly root = "/tmp",
    private readonly runtime?: CliRuntime) {}

  /** 状态读取绝不重新交付令牌。 */
  status(): InferenceStatus | null {
    return this.active ? { ...this.active.status } : null;
  }

  /** 授权和发起请求时按同一模型的有效配置核对档位。渠道密钥仅当次使用，不随授权缓存。 */
  private apiRoute({ selection, effort }: InferenceConfig) {
    const { channel, model } = this.channels.resolve(selection);
    if (effort !== undefined && !isWorkLoopEffort("api", modelConfig(channel, model).efforts, effort)) {
      throw new Error("所选 API 模型不支持该推理强度");
    }
    return { channel, model, effort };
  }

  /** 切换执行程序不应把现有授权转给新的 CLI。 */
  revokeCli(source: CliRoute["source"]) {
    if (!this.active || this.active.status.source === source) this.revoke();
  }

  /** 保存当前渠道（含更换密钥）或退出时同步失效，正在启动的旧监听器也不能转为有效。 */
  revoke(channelId?: string) {
    if (channelId !== undefined && this.active && (this.active.status.source !== "api" || !this.active.status.selection.startsWith(channelId + "/"))) return;
    this.generation++;
    const previous = this.active;
    this.active = undefined;
    previous?.cancelled.abort();
    previous?.close();
  }

  /** 每次显式授权轮换路径和 256 位随机令牌。失败不会恢复上一次授权。 */
  async enable(input: unknown): Promise<InferenceGrant> {
    this.revoke();
    const generation = this.generation;
    const config = configSchema.safeParse(input);
    if (!config.success) throw new Error("请选择轻量分析来源与模型");
    try {
      const { selection, source, effort } = config.data;
      let cli: CliRoute | undefined;
      let model: string;
      if (source === "api") {
        model = this.apiRoute(config.data).model;
      } else {
        if (!isCliAnalysisModel(source, selection)) throw new Error("无效的 CLI 模型");
        model = source + "/" + selection;
        if (!this.runtime) throw new Error("未接入 CLI");
        cli = await cliRoute(this.runtime, source, selection, effort);
        if (generation !== this.generation) throw new Error("启用已取消");
      }
      const revision = randomUUID();
      const token = issueToken();
      const listener = await listenPrivate(this.root,
        (raw, signal) => this.dispatch(revision, raw, signal),
        () => { if (generation === this.generation) this.revoke(); });
      if (generation !== this.generation) {
        listener.close();
        throw new Error("授权已变更");
      }
      const status = { ...config.data, revision };
      this.active = { status, token, model, cli, used: new Set(), busy: false, cancelled: new AbortController(), close: listener.close };
      return { ...status, socket: listener.socket, token };
    } catch {
      throw new Error("无法启用推理，请检查模型来源、推理强度和 Unix socket 权限");
    }
  }

  /** 仅供同账号私有套接字入口调用，不向调用方返回兼容通道的令牌。 */
  localRequest(request: Record<string, unknown>, signal: AbortSignal) {
    const auth = this.active;
    if (!auth) return failure("unauthorized");
    return this.dispatch(auth.status.revision, { ...request, token: auth.token },
      AbortSignal.any([signal, auth.cancelled.signal]), true);
  }

  private async dispatch(revision: string, raw: unknown, signal: AbortSignal, local = false) {
    const parsed = requestSchema.safeParse(raw);
    if (!parsed.success) return failure("invalid_request");
    const auth = this.active;
    const input = parsed.data;
    if (!auth || auth.status.revision !== revision || !matchesToken(input.token, auth.token)) return failure("unauthorized");
    if (input.op !== "run") {
      return { ok: true, version: 1, profile: "gworkloop", revision, model: auth.model,
        purpose: "classify", remaining: null, ...(local && input.contextVersion && { contextVersion: 1 }),
        ...(local && input.contextVersion && input.batchVersion && { batchVersion: 1 }) };
    }
    if (!local && ("items" in input.request || input.request.context)) return failure("invalid_request");
    if (input.revision !== revision) return failure("unauthorized");
    return this.run(auth, input.request, signal, input.usageDetails === true);
  }

  /** 调用前登记请求，防止相同请求在成功、取消或失败后被重复派发。 */
  private async run(auth: Authorization, request: Probe, signal: AbortSignal, detailed: boolean) {
    const id = request.requestId.toLowerCase();
    if (auth.used.has(id)) return failure("duplicate");
    if (auth.busy) return failure("busy");
    const route = auth.cli ?? this.apiRoute(auth.status);
    if (!auth.cli && route.model !== auth.model) return failure("unavailable");
    auth.used.add(id);
    auth.busy = true;
    const start = performance.now();
    try {
      const response = await classify(route, request, signal);
      if (this.active !== auth || signal.aborted) return failure("cancelled");
      if (!response.ok) return response;
      // v1 旧客户端严格校验字段。仅主动请求明细的客户端可以看到渠道提供的缓存分项。
      const usage = response.usage;
      return { ...response, usage: detailed || !usage ? usage : { input: usage.input, output: usage.output },
        version: 1, requestId: request.requestId, revision: auth.status.revision,
        model: auth.model, elapsedMs: Math.round(performance.now() - start) };
    } finally {
      auth.busy = false;
    }
  }
}
