// 把一次排查映射为 HCode 原生 Codex 回合。沿用现有执行锁、Git 占用检查、审批和取消，不处理令牌与协议。
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import type { ExternalSessionRequest } from "../../shared/externalLinks.js";
import type { ChatSendParams, PermissionRequestEvent } from "../../shared/types.js";
import type { TurnOutcome } from "../../shared/collaboration.js";
import type { AgentRegistry } from "../agents/registry.js";
import type { SessionExecutionService } from "../sessions/sessionExecutionService.js";
import { summarize, type InvestigationPolicy, type InvestigationState } from "./protocol.js";

const PERMISSION_MODES = { diagnose_first: "read-only", fix_ready: "untrusted" } as const;
const INTERRUPT_RETRY_MS = 500;

interface RunnerHost {
  execution: Pick<SessionExecutionService, "execute" | "isIdle" | "isReserved">;
  agents: Pick<AgentRegistry, "bySessionKey" | "respondPermission" | "trackPendingSession">;
  /** 侧栏中已登记的用户项目，不含应用管理的对话目录。 */
  projects(): readonly string[];
  /** 主窗口可用时才能展示会话和原生审批。 */
  windowReady(): boolean;
  defaultModel(): string;
  openSession(request: ExternalSessionRequest): void;
}

export interface InvestigationTurn {
  projectPath: string;
  policy: InvestigationPolicy;
  text: string;
  resumeSessionId?: string;
}

interface InvestigationResult {
  sessionKey: string;
  state: InvestigationState;
  sessionId: string | null;
  summary: string | null;
}

interface ActiveTurn {
  turn: InvestigationTurn;
  sessionId?: string;
  shown: boolean;
}

export class InvestigationRunner {
  private readonly active = new Map<string, ActiveTurn>();
  constructor(private readonly host: RunnerHost) {}

  /** 每次派发前重新核对登记状态和目录，授权后移除或删除的项目不能继续使用。 */
  available(projectPath: string) {
    return this.host.windowReady() && this.host.projects().includes(projectPath) &&
      statSync(projectPath, { throwIfNoEntry: false })?.isDirectory() === true;
  }

  /** 用户在 HCode 中接手或发起协作时，同一原生会话也视为占用。 */
  occupied(sessionKey: string) {
    return this.host.execution.isReserved(sessionKey) || !this.host.execution.isIdle(sessionKey);
  }

  /** 不抛出异常。只有原生终态才报告结局，回合可能已启动却没有终态时返回 unknown。 */
  async run(turn: InvestigationTurn, signal: AbortSignal, onSession: (sessionId: string) => void): Promise<InvestigationResult> {
    const sessionKey = randomUUID();
    const entry: ActiveTurn = { turn, shown: false };
    let started = false;
    let retry: ReturnType<typeof setInterval> | undefined;
    // 原生回合 ID 返回前的中断请求不会送达 Codex，须重试到回合结束。
    const interrupt = () => {
      retry ??= setInterval(() => void this.host.agents.bySessionKey(sessionKey)?.interrupt(sessionKey), INTERRUPT_RETRY_MS);
    };
    const result = (state: InvestigationState, summary: string | null = null): InvestigationResult =>
      ({ sessionKey, state, sessionId: entry.sessionId ?? turn.resumeSessionId ?? null, summary });
    this.active.set(sessionKey, entry);
    signal.addEventListener("abort", interrupt, { once: true });
    try {
      const params = this.params(sessionKey, turn);
      // 新会话在 Codex 写入历史索引前就要出现在侧栏，否则用户无法找到待审批的会话。
      if (!turn.resumeSessionId) this.host.agents.trackPendingSession(params);
      const outcome = await this.host.execution.execute(params, undefined, signal, randomUUID(), async sessionId => {
        // Codex 已建会话但尚未收到任务。此处抛错可确保撤销后的内容不会发给模型。
        if (signal.aborted) throw new Error("排查授权已撤销");
        entry.sessionId = sessionId;
        onSession(sessionId);
        started = true;
      });
      const state = this.settle(outcome, started, entry.sessionId);
      return result(state, state === "succeeded" ? summarize(outcome.text) : null);
    } catch (error) {
      console.warn("GWorkLoop 排查回合未正常结束", error instanceof Error ? error.name : "未知错误");
      return result(started ? "unknown" : "failed");
    } finally {
      clearInterval(retry);
      signal.removeEventListener("abort", interrupt);
      this.active.delete(sessionKey);
    }
  }

  /**
   * 处理本授权回合的原生审批，返回 true 表示已处理，无需再展示。
   * 排查模式强制只读，提权请求一律拒绝。修复模式打开会话，由用户在 HCode 中逐条决定。
   */
  handlePermission(event: PermissionRequestEvent): boolean {
    const entry = this.active.get(event.sessionKey);
    if (!entry) return false;
    if (entry.turn.policy === "diagnose_first" && event.toolName !== "AskUserQuestion") {
      this.host.agents.respondPermission(event.interactionId, { decision: "deny" });
      return true;
    }
    if (entry.sessionId && !entry.shown) {
      entry.shown = true;
      this.host.openSession({ agent: "codex", sessionId: entry.sessionId, projectPath: entry.turn.projectPath });
    }
    return false;
  }

  private params(sessionKey: string, turn: InvestigationTurn): ChatSendParams {
    const { projectPath, policy, text, resumeSessionId } = turn;
    // 续接沿用原线程模型，新会话使用 HCode 设置中的 Codex 默认模型。
    const model = resumeSessionId ? undefined : this.host.defaultModel();
    return {
      agent: "codex", sessionKey, projectPath, text, permissionMode: PERMISSION_MODES[policy],
      ...(resumeSessionId ? { resumeSessionId } : {}), ...(model ? { model } : {}),
    };
  }

  /** 已启动的回合若没有原生回合 ID，多为连接中断或请求超时，不能断言它已停止。 */
  private settle(outcome: TurnOutcome, started: boolean, sessionId?: string): InvestigationState {
    const interrupted = outcome.outcome === "cancelled" || outcome.outcome === "interrupted";
    if (!started) return interrupted ? "cancelled" : "failed";
    if (!outcome.nativeTurnId || outcome.nativeSessionId !== sessionId) return "unknown";
    if (interrupted) return "cancelled";
    return outcome.outcome === "succeeded" ? "succeeded" : "failed";
  }
}
