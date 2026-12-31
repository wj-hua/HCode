// 排查会话授权。独立于分类授权和远程操控，令牌、请求回执与可续接会话都只在主进程内存中存活。
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { CODING_SOURCES, type WorkLoopCli, type WorkLoopCodingSource } from "../../shared/inference.js";
import type { InvestigationConfig, InvestigationGrant, InvestigationStatus } from "../../shared/investigations.js";
import { openSchema } from "./contract.js";
import { listenPrivate } from "../inference/socket.js";
import { issueToken, matchesToken } from "../util/localCredential.js";
import type { InvestigationRunner } from "./sessionRunner.js";
import { failure, requestSchema, type InvestigationPolicy, type InvestigationState, type SendRequest } from "./protocol.js";

const configSchema = z.strictObject({
  source: z.enum(Object.keys(CODING_SOURCES) as WorkLoopCodingSource[]),
  allowFix: z.boolean(),
  model: z.string().trim().min(1),
  effort: z.string().min(1).optional(),
});

// 传输层失败也只能返回本协议的错误码。
const TRANSPORT_FAILURES = {
  invalid: failure("invalid_request"),
  unavailable: failure("unavailable"),
  timeout: failure("unavailable"),
  closed: failure("unauthorized"),
};

interface Receipt {
  state: InvestigationState;
  sessionId: string | null;
  summary: string | null;
}

interface ProjectTasks {
  identity: string;
  /** 同项目内按小写 UUID 去重。移除后仅保留已受理的请求号，不能重放旧任务。 */
  receipts: Map<string, Receipt | null>;
  sessions: Map<string, { policy: InvestigationPolicy; sessionKey: string }>;
}

interface RunningTask {
  project: ProjectTasks;
  controller: AbortController;
}

interface Authorization {
  status: InvestigationStatus;
  token: string;
  projects: Map<string, ProjectTasks>;
  running?: RunningTask;
  close: () => void;
}

export class InvestigationHost {
  private active?: Authorization;
  private pending?: InvestigationConfig;
  private generation = 0;
  constructor(
    private readonly runner: Pick<InvestigationRunner, "ready" | "projectIdentity" | "capabilities" | "occupied" | "run">,
    private readonly root = "/tmp",
    private readonly approveRepair?: (path: string, text: string, signal: AbortSignal) => Promise<boolean>,
  ) {}

  /** 状态读取绝不重新交付令牌。 */
  status(): InvestigationStatus | null {
    return this.active ? { ...this.active.status } : null;
  }

  /** 变更一类 CLI 路径时，其他工具已启用的排查会话继续有效。 */
  revokeCli(source: WorkLoopCli) {
    if ((this.active?.status ?? this.pending)?.source === source) this.revoke();
  }

  /** 更新渠道时同步失效，防止已发放或正在启用的权限随密钥变化而转移。 */
  revokeChannel(channelId: string) {
    const selection = this.active?.status ?? this.pending;
    if (selection?.source === "api" && selection.model.startsWith(channelId + "/")) this.revoke();
  }

  /** 移除项目只清除该项目的回执和续接资格。退出或撤销整个能力时才关闭监听器。 */
  revoke(projectPath?: string) {
    const previous = this.active;
    if (projectPath !== undefined) {
      const project = previous?.projects.get(projectPath);
      if (!project) return;
      project.sessions.clear();
      for (const id of project.receipts.keys()) project.receipts.set(id, null);
      if (previous?.running?.project === project) previous.running.controller.abort();
      return;
    }
    this.generation++;
    this.pending = undefined;
    this.active = undefined;
    previous?.running?.controller.abort();
    previous?.close();
  }

  /** 每次显式授权绑定模型、推理强度和修复能力，并轮换路径、版本和令牌。失败不会恢复上一次授权。 */
  async enable(input: unknown): Promise<InvestigationGrant> {
    this.revoke();
    const generation = this.generation;
    const config = configSchema.safeParse(input);
    if (!config.success) throw new Error("请选择编码模型并确认修复权限");
    this.pending = config.data;
    try {
      return await this.listen(config.data, generation);
    } finally {
      if (this.generation === generation) this.pending = undefined;
    }
  }

  /** 目录校验和 socket 监听都有异步间隔，期间任何对应来源的撤销都必须生效。 */
  private async listen(config: InvestigationConfig, generation: number): Promise<InvestigationGrant> {
    const capabilities = await this.runner.capabilities(config);
    if (capabilities.allowDiagnose === false && !config.allowFix) throw new Error("当前 CLI 不支持只读排查，请更换来源");
    // 等待模型目录期间，窗口可能关闭或用户已撤销授权。
    if (generation !== this.generation || !this.runner.ready()) throw new Error("授权已变更");
    const revision = randomUUID();
    const listener = await listenPrivate(this.root, async raw => this.dispatch(revision, raw),
      () => { if (generation === this.generation) this.revoke(); }, TRANSPORT_FAILURES);
    if (generation !== this.generation || !this.runner.ready()) {
      listener.close();
      throw new Error("授权已变更");
    }
    const status = { ...config, ...capabilities, revision };
    const token = issueToken();
    this.active = { status, token, projects: new Map(), close: listener.close };
    return { ...status, socket: listener.socket, token };
  }

  /** 按请求路径隔离，目录被移除或替换时作废原任务。只有受理后才留存新项目。 */
  private projectTasks(auth: Authorization, projectPath: string): ProjectTasks | null {
    const identity = this.runner.projectIdentity(projectPath);
    const previous = auth.projects.get(projectPath);
    if (previous && previous.identity !== identity) this.revoke(projectPath);
    if (!identity) return null;
    if (previous?.identity === identity) return previous;
    return { identity, receipts: previous?.receipts ?? new Map(), sessions: new Map() };
  }

  /** 只允许当前授权内登记的请求跳转。客户端提供的会话号只做比对，实际目标来自宿主回执。 */
  sessionTarget(raw: unknown) {
    const auth = this.active;
    const parsed = openSchema.safeParse(raw);
    if (!auth || !parsed.success || !this.runner.ready() || auth.status.revision !== parsed.data.revision) return;
    const { projectPath, requestId, sessionId } = parsed.data;
    const receipt = this.projectTasks(auth, projectPath)?.receipts.get(requestId.toLowerCase());
    if (receipt?.sessionId !== sessionId) return;
    return { projectPath, agent: auth.status.source, sessionId: receipt.sessionId };
  }

  /** 同账号入口沿用原协议，调用方不能注入凭据、绕过策略或指定模型。 */
  localRequest(request: Record<string, unknown>) {
    const auth = this.active;
    if (!auth || (request.policy === "fix_ready" && !this.approveRepair)) return failure("unauthorized");
    return this.dispatch(auth.status.revision, { ...request, token: auth.token });
  }

  /** 全程同步。从查重到登记回执之间没有 await，并发请求无法重复派发。 */
  private dispatch(revision: string, raw: unknown) {
    const parsed = requestSchema.safeParse(raw);
    if (!parsed.success) return failure("invalid_request");
    const auth = this.active;
    const input = parsed.data;
    if (!auth || auth.status.revision !== revision || !matchesToken(input.token, auth.token)) return failure("unauthorized");
    if (!this.runner.ready()) return failure("unavailable");
    if (input.op === "status") {
      const { allowFix, allowDiagnose } = auth.status;
      return { ok: true, version: 1, revision, projectPath: null, allowFix, allowDiagnose };
    }
    if (input.revision !== revision) return failure("unauthorized");
    const project = this.projectTasks(auth, input.projectPath);
    if (!project) return failure("invalid_request");
    if (input.op === "send") return this.send(auth, project, input);
    const receipt = project.receipts.get(input.requestId.toLowerCase());
    return receipt ? this.reply(auth, input, receipt) : failure("not_found");
  }

  private send(auth: Authorization, project: ProjectTasks, input: SendRequest) {
    const id = input.requestId.toLowerCase();
    if (project.receipts.has(id)) return failure("duplicate");
    if (input.policy === "diagnose_first" && auth.status.allowDiagnose === false) return failure("invalid_request");
    if (input.policy === "fix_ready" && !auth.status.allowFix) return failure("unauthorized");
    if (input.resumeSessionId) {
      const session = project.sessions.get(input.resumeSessionId);
      // 续接条件不满足时尚未受理。not_found 留给 get，以免客户端把明确拒绝误判为回执丢失。
      if (!session || session.policy !== input.policy) return failure("conflict");
      if (this.runner.occupied(session.sessionKey)) return failure("busy");
    }
    if (auth.running) return failure("busy");
    const receipt: Receipt = { state: "running", sessionId: input.resumeSessionId ?? null, summary: null };
    auth.projects.set(input.projectPath, project);
    project.receipts.set(id, receipt);
    auth.running = { project, controller: new AbortController() };
    void this.track(auth, auth.running, input, receipt);
    return this.reply(auth, input, receipt);
  }

  /** 连接在受理后即关闭，回合在后台推进，结果只写入回执供 get 查询。 */
  private async track(auth: Authorization, task: RunningTask, input: SendRequest, receipt: Receipt) {
    const { source, model, effort } = auth.status;
    const { policy, text, resumeSessionId, projectPath } = input;
    const { project, controller } = task;
    // 先认领再等审批，避免同一请求弹出两次。窗口关闭、拒绝或目录已被替换均禁止启动。
    if (policy === "fix_ready" && this.approveRepair) {
      const approved = await this.approveRepair(projectPath, text, controller.signal).catch(() => {
        console.warn("未能完成本机修复确认");
        return false;
      });
      if (controller.signal.aborted || this.active !== auth) {
        if (auth.running === task) auth.running = undefined;
        return;
      }
      if (!approved || !this.runner.ready() || this.runner.projectIdentity(projectPath) !== project.identity) {
        auth.running = undefined;
        receipt.state = "cancelled";
        return;
      }
    }
    const { sessionKey, ...result } = await this.runner.run({
      source, model, effort, projectPath, projectIdentity: project.identity, policy, text, resumeSessionId,
    }, controller.signal, sessionId => { receipt.sessionId = sessionId; });
    auth.running = undefined;
    // 即使原生中断与正常完成同时到达，已移除项目也不能重新获得续接资格。
    if (controller.signal.aborted) return;
    Object.assign(receipt, result);
    if (!result.sessionId) return;
    if (result.state === "succeeded") project.sessions.set(result.sessionId, { policy, sessionKey });
    // 结局不明的原生会话可能仍在执行，本授权内不再允许续接。
    if (result.state === "unknown") project.sessions.delete(result.sessionId);
  }

  private reply(auth: Authorization, input: Pick<SendRequest, "requestId" | "projectPath">, receipt: Receipt) {
    const { projectPath, requestId } = input;
    return { ok: true, version: 1, requestId, revision: auth.status.revision, projectPath, ...receipt };
  }
}
