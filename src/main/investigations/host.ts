// 排查会话授权。独立于分类授权和远程操控，令牌、请求回执与可续接会话都只在主进程内存中存活。
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { InvestigationGrant, InvestigationStatus } from "../../shared/investigations.js";
import { listenPrivate } from "../inference/socket.js";
import { issueToken, matchesToken } from "../util/localCredential.js";
import type { InvestigationRunner } from "./codexRunner.js";
import { failure, requestSchema, type InvestigationPolicy, type InvestigationState, type SendRequest } from "./protocol.js";

const configSchema = z.strictObject({ projectPath: z.string().min(1).max(4096), allowFix: z.boolean() });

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

interface Authorization {
  status: InvestigationStatus;
  token: string;
  /** 键为小写请求 UUID。授权期间不淘汰，否则旧请求可能再次派发。 */
  receipts: Map<string, Receipt>;
  /** 本次授权内成功过的原生会话，续接时核对策略和占用。 */
  sessions: Map<string, { policy: InvestigationPolicy; sessionKey: string }>;
  running: boolean;
  abort: AbortController;
  close: () => void;
}

export class InvestigationHost {
  private active?: Authorization;
  private generation = 0;
  constructor(private readonly runner: Pick<InvestigationRunner, "available" | "occupied" | "run">, private readonly root = "/tmp") {}

  /** 状态读取绝不重新交付令牌。 */
  status(): InvestigationStatus | null {
    return this.active ? { ...this.active.status } : null;
  }

  /** 撤销会关闭入口并中断本授权仍在运行的回合。传入项目路径时只撤销该项目的授权。 */
  revoke(projectPath?: string) {
    if (projectPath !== undefined && this.active && this.active.status.projectPath !== projectPath) return;
    this.generation++;
    const previous = this.active;
    this.active = undefined;
    previous?.abort.abort();
    previous?.close();
  }

  /** 每次显式授权只覆盖一个已登记项目，并轮换路径、版本和令牌。失败不会恢复上一次授权。 */
  async enable(input: unknown): Promise<InvestigationGrant> {
    this.revoke();
    const generation = this.generation;
    const config = configSchema.safeParse(input);
    if (!config.success || !this.runner.available(config.data.projectPath)) throw new Error("请选择仍然存在的已添加项目");
    const revision = randomUUID();
    const listener = await listenPrivate(this.root, async raw => this.dispatch(revision, raw),
      () => { if (generation === this.generation) this.revoke(); }, TRANSPORT_FAILURES);
    if (generation !== this.generation) {
      listener.close();
      throw new Error("授权已变更");
    }
    const status = { ...config.data, revision, socket: listener.socket };
    const token = issueToken();
    this.active = { status, token, receipts: new Map(), sessions: new Map(), running: false,
      abort: new AbortController(), close: listener.close };
    return { ...status, token };
  }

  /** 全程同步。从查重到登记回执之间没有 await，并发请求无法重复派发。 */
  private dispatch(revision: string, raw: unknown) {
    const parsed = requestSchema.safeParse(raw);
    if (!parsed.success) return failure("invalid_request");
    const auth = this.active;
    const input = parsed.data;
    if (!auth || auth.status.revision !== revision || !matchesToken(input.token, auth.token)) return failure("unauthorized");
    const { projectPath, allowFix } = auth.status;
    if (input.op === "status") {
      if (!this.runner.available(projectPath)) return failure("unavailable");
      return { ok: true, version: 1, revision, projectPath, allowFix };
    }
    if (input.revision !== revision || input.projectPath !== projectPath) return failure("unauthorized");
    if (input.op === "send") return this.send(auth, input);
    const receipt = auth.receipts.get(input.requestId.toLowerCase());
    return receipt ? this.reply(auth, input.requestId, receipt) : failure("not_found");
  }

  private send(auth: Authorization, input: SendRequest) {
    const id = input.requestId.toLowerCase();
    if (auth.receipts.has(id)) return failure("duplicate");
    if (input.policy === "fix_ready" && !auth.status.allowFix) return failure("unauthorized");
    if (input.resumeSessionId) {
      const session = auth.sessions.get(input.resumeSessionId);
      if (!session) return failure("not_found");
      if (session.policy !== input.policy) return failure("conflict");
      if (this.runner.occupied(session.sessionKey)) return failure("busy");
    }
    if (auth.running) return failure("busy");
    if (!this.runner.available(auth.status.projectPath)) return failure("unavailable");
    const receipt: Receipt = { state: "running", sessionId: input.resumeSessionId ?? null, summary: null };
    auth.receipts.set(id, receipt);
    auth.running = true;
    void this.track(auth, input, receipt);
    return this.reply(auth, input.requestId, receipt);
  }

  /** 连接在受理后即关闭，回合在后台推进，结果只写入回执供 get 查询。 */
  private async track(auth: Authorization, input: SendRequest, receipt: Receipt) {
    const { policy, text, resumeSessionId } = input;
    const { sessionKey, ...result } = await this.runner.run({
      projectPath: auth.status.projectPath, policy, text, resumeSessionId,
    }, auth.abort.signal, sessionId => { receipt.sessionId = sessionId; });
    auth.running = false;
    Object.assign(receipt, result);
    if (!result.sessionId) return;
    if (result.state === "succeeded") auth.sessions.set(result.sessionId, { policy, sessionKey });
    // 结局不明的原生会话可能仍在执行，本授权内不再允许续接。
    if (result.state === "unknown") auth.sessions.delete(result.sessionId);
  }

  private reply(auth: Authorization, requestId: string, receipt: Receipt) {
    const { revision, projectPath } = auth.status;
    return { ok: true, version: 1, requestId, revision, projectPath, ...receipt };
  }
}
