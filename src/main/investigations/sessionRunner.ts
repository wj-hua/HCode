// 把一次排查映射为 HCode 编码会话。沿用现有执行锁、Git 占用检查、审批和取消，不处理令牌与协议。
import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { sep } from "node:path";
import { agyReadOnlySupported } from "../../shared/agyModels.js";
import { isWorkLoopEffort, isWorkLoopModel, workLoopEfforts } from "../../shared/inference.js";
import type { InvestigationConfig, InvestigationStatus } from "../../shared/investigations.js";
import type { ExternalSessionRequest } from "../../shared/externalLinks.js";
import type { ChatSendParams, PermissionRequestEvent } from "../../shared/types.js";
import type { TurnOutcome } from "../../shared/collaboration.js";
import type { AgentRegistry } from "../agents/registry.js";
import type { SessionExecutionService } from "../sessions/sessionExecutionService.js";
import { summarize, type InvestigationPolicy, type InvestigationState } from "./protocol.js";

// 自定义 API 在工作区写入模式逐次审批文件变更。只有普通对话的完全放行模式允许执行命令。
const MODES = {
  codex: { diagnose_first: "read-only", fix_ready: "untrusted" },
  api: { diagnose_first: "read-only", fix_ready: "workspace-write" },
  claude: { diagnose_first: "default", fix_ready: "default" },
  agy: { diagnose_first: "default", fix_ready: "default" },
} as const;
const INTERRUPT_RETRY_MS = 500;

interface RunnerHost {
  platform?: NodeJS.Platform;
  execution: Pick<SessionExecutionService, "execute" | "isIdle" | "isReserved">;
  agents: Pick<AgentRegistry, "get" | "bySessionKey" | "respondPermission" | "trackPendingSession">;
  /** 应用管理的非项目对话目录，不能作为排查工作区。 */
  conversationPath: string;
  /** 主窗口可用时才能展示会话和原生审批。 */
  windowReady(): boolean;
  openSession(request: ExternalSessionRequest): void;
}

export interface InvestigationTurn extends Pick<InvestigationConfig, "source" | "model" | "effort"> {
  projectPath: string;
  projectIdentity: string;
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

function withinDirectory(path: string, root: string) {
  return path === root || path.startsWith(root + sep);
}

export class InvestigationRunner {
  private readonly active = new Map<string, ActiveTurn>();
  constructor(private readonly host: RunnerHost) {}

  /** 以当前安装及模型目录决定本次可用策略，不能把普通 ACP 审批当成强制只读。 */
  async capabilities({ source, model, effort }: InvestigationConfig): Promise<Pick<InvestigationStatus, "allowDiagnose">> {
    const provider = this.host.agents.get(source);
    const status = await provider.getStatus(true);
    if (!status.found || status.error) {
      throw new Error(source === "api" ? "自定义 API 不可用，请检查模型提供商设置" : "编码工具不可用，请核对安装路径");
    }
    const models = await provider.listModels(true);
    const selected = models.find(option => option.value === model);
    if (!selected || !isWorkLoopModel(source, model)) {
      throw new Error("所选编码模型不可用，请重新选择");
    }
    if (effort !== undefined && !isWorkLoopEffort(source, workLoopEfforts(selected), effort)) {
      throw new Error("所选编码模型的推理强度不可用，请重新选择");
    }
    if (source === "agy" && !agyReadOnlySupported(status.version, this.host.platform ?? process.platform)) {
      return { allowDiagnose: false };
    }
    return {};
  }

  /** 授权只要求可在桌面处理审批，项目在具体任务到达时再查。 */
  ready() {
    return this.host.windowReady();
  }

  /** 每次按请求目录核对真实路径和文件系统身份，避免链接重定向或同名替换后找回旧回执。 */
  projectIdentity(projectPath: string): string | null {
    const { conversationPath } = this.host;
    if (withinDirectory(projectPath, conversationPath)) return null;
    try {
      const location = realpathSync.native(projectPath);
      // 对话目录由桌面首次使用时创建。存在时也要排除通过符号链接指向它的路径。
      if (statSync(conversationPath, { throwIfNoEntry: false }) &&
          withinDirectory(location, realpathSync.native(conversationPath))) return null;
      const current = statSync(location, { bigint: true });
      return current.isDirectory() ? JSON.stringify([location, String(current.dev), String(current.ino)]) : null;
    } catch (error) {
      if (error instanceof Error && "syscall" in error) return null;
      throw error;
    }
  }

  /** 用户在 HCode 中接手或发起协作时，同一原生会话也视为占用。 */
  occupied(sessionKey: string) {
    return this.host.execution.isReserved(sessionKey) || !this.host.execution.isIdle(sessionKey);
  }

  /** 不抛出异常。只有原生终态才报告结局，回合可能已启动却没有终态时返回 unknown。 */
  async run(turn: InvestigationTurn, signal: AbortSignal, onSession: (sessionId: string) => void): Promise<InvestigationResult> {
    const sessionKey = randomUUID();
    const entry: ActiveTurn = { turn, shown: false };
    const executionTurnId = randomUUID();
    let retry: ReturnType<typeof setInterval> | undefined;
    // 原生回合 ID 返回前的中断请求不会送达 Codex，须重试到回合结束。
    const interrupt = () => {
      if (turn.source !== "codex") return;
      retry ??= setInterval(() => void this.host.agents.bySessionKey(sessionKey)?.interrupt(sessionKey), INTERRUPT_RETRY_MS);
    };
    const result = (state: InvestigationState, summary: string | null = null): InvestigationResult =>
      ({ sessionKey, state, sessionId: entry.sessionId ?? turn.resumeSessionId ?? null, summary });
    this.active.set(sessionKey, entry);
    signal.addEventListener("abort", interrupt, { once: true });
    try {
      const params = this.params(sessionKey, turn);
      const useResearch = (turn.source === "claude" || turn.source === "agy") && turn.policy === "diagnose_first";
      const research = useResearch ? { root: turn.projectPath } : undefined;
      // 安装路径未变也可能升级了 agy。发送前重新核对，旧授权不能让新版本绕过只读验证。
      if (turn.source === "agy" && research) {
        const status = await this.host.agents.get(turn.source).getStatus(true);
        if (!status.found || status.error || !agyReadOnlySupported(status.version, this.host.platform ?? process.platform)) {
          return result("failed");
        }
        if (signal.aborted) return result("cancelled");
      }
      // 受限角色不继承普通工程工具。原生审批出现时用户须能在侧栏找到对应会话。
      if (!turn.resumeSessionId) this.host.agents.trackPendingSession(params);
      const outcome = await this.host.execution.execute(params, research, signal, executionTurnId, async sessionId => {
        // 身份校验早于证据发送，续接不得悄悄另开新会话。
        if (!sessionId || (turn.resumeSessionId && sessionId !== turn.resumeSessionId)) throw new Error("排查会话身份已变化");
        if (signal.aborted || !this.ready() || this.projectIdentity(turn.projectPath) !== turn.projectIdentity) {
          throw new Error("排查授权或项目目录已变更");
        }
        entry.sessionId = sessionId;
        onSession(sessionId);
      });
      const state = this.settle(outcome, entry, executionTurnId, sessionKey);
      return result(state, state === "succeeded" ? summarize(outcome.text) : null);
    } catch (error) {
      console.warn("GWorkLoop 排查回合未正常结束", error instanceof Error ? error.name : "未知错误");
      return result(entry.sessionId ? "unknown" : "failed");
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
      this.host.openSession({ agent: entry.turn.source, sessionId: entry.sessionId, projectPath: entry.turn.projectPath });
    }
    return false;
  }

  private params(sessionKey: string, turn: InvestigationTurn): ChatSendParams {
    const { source, projectPath, policy, text, resumeSessionId } = turn;
    // Codex 从原线程恢复模型，但推理强度是回合参数，续接时也要传递本次授权的选择。
    return {
      agent: source, sessionKey, projectPath, text,
      permissionMode: MODES[source][policy],
      ...(resumeSessionId ? { resumeSessionId } : {}),
      ...(!resumeSessionId || source !== "codex" ? { model: turn.model } : {}),
      ...(turn.effort ? { effort: turn.effort } : {}),
    };
  }

  /** 可信终态必须匹配请求与原生会话。只有 Codex 额外提供原生回合号，缺失时不能确认执行结局。 */
  private settle(outcome: TurnOutcome, entry: ActiveTurn, executionTurnId: string, sessionKey: string): InvestigationState {
    const interrupted = outcome.outcome === "cancelled" || outcome.outcome === "interrupted";
    if (outcome.agent !== entry.turn.source || outcome.executionTurnId !== executionTurnId || outcome.sessionKey !== sessionKey) return "unknown";
    if (!entry.sessionId) {
      if (outcome.outcome === "succeeded") return "unknown";
      return interrupted ? "cancelled" : "failed";
    }
    if (outcome.nativeSessionId !== entry.sessionId || (outcome.agent === "codex" && !outcome.nativeTurnId)) return "unknown";
    if (interrupted) return "cancelled";
    return outcome.outcome === "succeeded" ? "succeeded" : "failed";
  }
}
