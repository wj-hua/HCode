import { readAsyncReply } from "../../../shared/codexAsyncQuestions.js";
// Codex 接入：历史（thread/list、thread/turns/list）+ 实时会话 + 审批，全部通过一个共享的 codex app-server。
import { randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AGENTS } from "../../../shared/agents.js";
import { isTurnStartInput } from "../../../shared/conversationTurns.js";
import type {
  AgentQuota,
  AgentStatus,
  ChatSendParams,
  ForkParams,
  ModelOption,
  PermissionDecision,
  PermissionMode,
  QuotaResetCreditOutcome,
  SessionLoadResult,
  SessionSummary,
  SlashCommandOption,
  SkillEntry,
  McpEntry,
  ChatSteerParams,
  ChatSteerResult,
} from "../../../shared/types.js";
import { probeCli } from "../../util/locateCli.js";
import { codexQuota, codexResetOutcome, quotaError, quotaUnavailable } from "../quota.js";
import { isRecord } from "../rowProjectorBase.js";
import type { AgentEvents, AgentProvider, AgentSendParams } from "../types.js";
import { AppServerClient, type ServerRequest } from "./appServerClient.js";
import { codexHistoryTitle, codexThreadIdFromPath } from "./codexHistory.js";
import { projectCodexTurns, type CodexTurn } from "./codexProjector.js";
import { CodexSession } from "./codexSession.js";
import { isCodexResearchVersion } from "../../sessions/researchRuntime.js";
import { probeCodexHostedProtocol } from "./hostedProtocol.js";
import { readToolCatalog, sourceCatalogReason } from "./toolCatalog.js";
import { listCodexSubagents } from "./subagents.js";

const CODEX_HOME = process.env.CODEX_HOME ?? join(homedir(), ".codex");
/** 列表里只显示人发起的会话（不含子 agent / 自动审查等内部线程）。 */
const LISTED_SOURCES = ["cli", "vscode", "exec", "appServer"];

const HISTORY_CHANGE_WINDOW_MS = 800;

interface CodexThread {
  id: string;
  name: string | null;
  preview: string;
  cwd: string;
  createdAt: number;
  updatedAt: number;
  recencyAt?: number | null;
  parentThreadId?: string | null;
  ephemeral?: boolean;
  gitInfo?: { branch?: string | null } | null;
}

interface CodexSkill {
  name: string;
  description: string;
  path: string;
  enabled: boolean;
  interface?: { shortDescription?: string };
}

function toSummary(thread: CodexThread): SessionSummary | null {
  if (!thread.cwd || thread.parentThreadId || thread.ephemeral) return null;
  const updated = (thread.recencyAt ?? thread.updatedAt) * 1000;
  return {
    id: thread.id,
    agent: "codex",
    projectPath: thread.cwd,
    title: codexHistoryTitle(thread.name, thread.preview),
    createdAt: thread.createdAt * 1000,
    updatedAt: updated,
    ...(thread.gitInfo?.branch ? { gitBranch: thread.gitInfo.branch } : {}),
  };
}

export class CodexAgent implements AgentProvider {
  readonly kind = "codex" as const;
  private readonly client: AppServerClient;
  private readonly sessions = new Map<string, CodexSession>();
  private status: AgentStatus | null = null;
  private cache: SessionSummary[] | null = null;
  private loading: Promise<SessionSummary[]> | null = null;
  private models: ModelOption[] | null = null;
  private readonly skills = new Map<string, Promise<CodexSkill[]>>();
  private watcher: FSWatcher | null = null;
  private watchTimer: ReturnType<typeof setTimeout> | null = null;
  /** 每次失效 +1；进行中的列表请求返回时如果代数已变，就不写缓存。 */
  private generation = 0;

  constructor(
    private readonly events: AgentEvents,
    private readonly getEnv: () => Record<string, string>,
    private readonly getPathOverride: () => string,
    appVersion: string,
  ) {
    this.client = new AppServerClient(async () => {
      const status = await this.getStatus();
      if (!status.found || !status.path) throw new Error("未找到 codex 命令，请在设置中指定路径");
      const env = this.getEnv();
      const protocol = await probeCodexHostedProtocol(status.path, env);
      if (!protocol.supported) console.warn(`[HCode Codex] ${protocol.reason}`);
      return { path: status.path, env, experimentalApi: protocol.supported, ...(!protocol.supported ? { hostedToolsUnavailableReason: protocol.reason } : {}) };
    }, appVersion);
    this.client.on("notification", (method: string, params: Record<string, unknown>) =>
      this.onNotification(method, params),
    );
    this.client.on("request", (request: ServerRequest) => this.onServerRequest(request));
    this.client.on("exit", (reason: string) => {
      for (const session of this.sessions.values()) session.detach(reason);
    });
  }

  async getStatus(refresh = false): Promise<AgentStatus> {
    if (!this.status || refresh) {
      this.status = await probeCli("codex", "codex", this.getEnv(), this.getPathOverride());
    }
    return this.status;
  }

  /** 用户手动刷新和授权前核对必须读取 CLI 当前目录，不能依赖上次登录的缓存。 */
  async listModels(refresh = false): Promise<ModelOption[]> {
    if (refresh) this.models = null;
    if (this.models) return this.models;
    try {
      const result = await this.client.call<{
        data: {
          model: string;
          displayName: string;
          description: string;
          hidden: boolean;
          isDefault?: boolean;
          supportedReasoningEfforts?: { reasoningEffort: string }[];
        }[];
      }>("model/list", {});
      const efforts = (model: (typeof result.data)[number]) =>
        model.supportedReasoningEfforts?.map((item) => item.reasoningEffort);
      const defaultModel = result.data.find((model) => model.isDefault);
      this.models = [
        { ...AGENTS.codex.models[0]!, ...(defaultModel ? { efforts: efforts(defaultModel) } : {}) },
        ...result.data
          .filter((model) => !model.hidden)
          .map((model) => ({
            value: model.model,
            label: model.displayName || model.model,
            description: model.description,
            efforts: efforts(model),
          })),
      ];
    } catch {
      return AGENTS.codex.models;
    }
    return this.models;
  }

  private listSkills(projectPath: string): Promise<CodexSkill[]> {
    const cached = this.skills.get(projectPath);
    if (cached) return cached;
    const loading = this.client.call<{ data: { cwd: string; skills: CodexSkill[] }[] }>("skills/list", {
      cwds: [projectPath],
    }).then((result) => {
      const unique = new Map<string, CodexSkill>();
      for (const skill of result.data[0]?.skills ?? []) {
        if (skill.enabled && skill.name && !unique.has(skill.name)) unique.set(skill.name, skill);
      }
      return [...unique.values()];
    })
      .catch(() => {
        this.skills.delete(projectPath);
        return [];
      });
    this.skills.set(projectPath, loading);
    return loading;
  }

  async listManagedSkills(projectPath: string): Promise<SkillEntry[]> {
    const result = await this.client.call<{ data: { skills: (CodexSkill & { scope?: string })[] }[] }>("skills/list", {
      cwds: [projectPath], forceReload: true,
    });
    return (result.data[0]?.skills ?? []).map((skill) => ({
      name: skill.name,
      description: skill.interface?.shortDescription || skill.description,
      path: skill.path,
      scope: skill.scope ?? "user",
      enabled: skill.enabled,
      canToggle: true,
    }));
  }

  async setSkillEnabled(path: string, enabled: boolean): Promise<void> {
    await this.client.call("skills/config/write", { path, enabled });
    this.skills.clear();
  }

  async listManagedMcp(projectPath: string): Promise<McpEntry[]> {
    const result = await this.client.call<{
      config: { mcp_servers?: Record<string, { enabled?: boolean; url?: string }> };
      layers: { name: { type: string }; config: { mcp_servers?: Record<string, unknown> } }[] | null;
    }>("config/read", { cwd: projectPath, includeLayers: true });
    const projectNames = new Set((result.layers ?? [])
      .filter((layer) => layer.name.type === "project")
      .flatMap((layer) => Object.keys(layer.config?.mcp_servers ?? {})));
    return Object.entries(result.config.mcp_servers ?? {}).map(([name, config]) => {
      const project = projectNames.has(name);
      const enabled = config.enabled !== false;
      return {
        name,
        scope: project ? "project" : "user",
        status: enabled ? "已配置" : "已停用",
        enabled,
        canToggle: !project && /^[\w-]+$/.test(name),
        canRemove: !project,
        detail: config.url ? "HTTP" : "stdio",
      };
    });
  }

  async setMcpEnabled(name: string, enabled: boolean): Promise<void> {
    if (!/^[\w-]+$/.test(name)) throw new Error("此 MCP 名称暂不支持切换，请在配置文件中修改");
    await this.client.call("config/value/write", {
      keyPath: `mcp_servers.${name}.enabled`, value: enabled, mergeStrategy: "upsert",
    });
    await this.client.call("config/mcpServer/reload", {}).catch(() => {});
  }

  async listCommands(projectPath: string, sessionKey?: string, sessionId?: string): Promise<SlashCommandOption[]> {
    const hasThread = Boolean(sessionId || (sessionKey && this.sessions.get(sessionKey)?.threadId));
    const builtins: SlashCommandOption[] = [
      { name: "review", description: "审查当前工作区的改动" },
      ...(hasThread ? [{ name: "compact", description: "压缩当前会话的上下文" }] : []),
    ];
    const reserved = new Set(["review", "compact"]);
    const skills = (await this.listSkills(projectPath))
      .filter((skill) => skill.name && !reserved.has(skill.name.toLowerCase()))
      .map((skill): SlashCommandOption => ({
        name: skill.name,
        description: skill.interface?.shortDescription || skill.description,
        argumentHint: "任务描述",
        kind: "skill",
      }));
    return [...builtins, ...skills];
  }

  /** 只有 ChatGPT 账号登录才有订阅额度；API key 等登录方式返回 unavailable。 */
  async getQuota(): Promise<AgentQuota> {
    const status = await this.getStatus();
    if (!status.found) return quotaError("codex", "未找到 codex 命令");
    try {
      const { account } = await this.client.call<{ account: { type?: string } | null }>("account/read", {});
      if (!account) return quotaUnavailable("codex", "codex 尚未登录");
      if (account.type !== "chatgpt") return quotaUnavailable("codex", "当前登录方式没有订阅额度（API key 等）");
      const result = await this.client.call("account/rateLimits/read", { excludeResetCreditDetails: false });
      return codexQuota(result);
    } catch (error) {
      return quotaError("codex", error);
    }
  }

  /**
   * 消耗一张 Codex 重置卡立即重置限额；必须由用户明确二次确认后调用。
   * 每次调用生成独立 UUID 作为 idempotencyKey；未传 creditId 时由后端自动选择下一张可用卡。
   */
  async redeemResetCredit(creditId?: string): Promise<QuotaResetCreditOutcome> {
    const status = await this.getStatus();
    if (!status.found) throw new Error("未找到 codex 命令");
    const { account } = await this.client.call<{ account: { type?: string } | null }>("account/read", {});
    if (!account) throw new Error("codex 尚未登录");
    if (account.type !== "chatgpt") throw new Error("当前登录方式不支持使用重置卡");
    const trimmedCreditId = creditId?.trim();
    const result = await this.client.call("account/rateLimitResetCredit/consume", {
      idempotencyKey: randomUUID(),
      ...(trimmedCreditId ? { creditId: trimmedCreditId } : {}),
    });
    return codexResetOutcome(result);
  }

  // ───────────────────────── 历史 ─────────────────────────

  async listSessions(refresh = false): Promise<SessionSummary[]> {
    if (refresh) { this.generation++; this.cache = null; this.loading = null; }
    if (this.cache) return this.cache;
    const status = await this.getStatus();
    if (!status.found) return [];
    if (!this.loading) {
      const generation = this.generation;
      this.loading = this.fetchAllThreads()
        .then((threads) => {
          const list = threads
            .map(toSummary)
            .filter((item): item is SessionSummary => item !== null)
            .sort((a, b) => b.updatedAt - a.updatedAt);
          if (generation === this.generation) this.cache = list;
          return list;
        })
        .catch((error: unknown) => { if (refresh) throw error; return [] as SessionSummary[]; })
        .finally(() => {
          if (generation === this.generation) this.loading = null;
        });
    }
    return this.loading;
  }

  private async fetchAllThreads(): Promise<CodexThread[]> {
    const threads: CodexThread[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 100; page++) {
      const result: { data: CodexThread[]; nextCursor: string | null } = await this.client.call("thread/list", {
        limit: 200,
        sortKey: "updated_at",
        sourceKinds: LISTED_SOURCES,
        useStateDbOnly: true,
        ...(cursor ? { cursor } : {}),
      });
      threads.push(...result.data);
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return threads;
  }

  private async loadTurns(threadId: string): Promise<CodexTurn[]> {
    const turns: CodexTurn[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 200; page++) {
      const result: { data: CodexTurn[]; nextCursor: string | null } = await this.client.call("thread/turns/list", {
        threadId,
        itemsView: "full",
        sortDirection: "asc",
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      turns.push(...result.data);
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return turns;
  }

  async loadSession(id: string, _projectPath: string): Promise<SessionLoadResult> {
    const [turns, sessions, threadInfo] = await Promise.all([
      this.loadTurns(id),
      this.listSessions(),
      this.client.call<{ thread?: { model?: string | null; reasoningEffort?: string | null } }>("thread/read", {
        threadId: id,
        includeTurns: false,
      }).catch(() => null),
    ]);
    const summary = sessions.find((item) => item.id === id) ?? null;
    const model = threadInfo?.thread?.model || undefined;
    const effort = threadInfo?.thread?.reasoningEffort || undefined;
    return {
      summary,
      rows: projectCodexTurns(turns).snapshot(),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
    };
  }

  listSubagents(id: string, projectPath: string) {
    return listCodexSubagents(this.client, id, projectPath);
  }

  async loadSubagent(id: string, projectPath: string, childId: string) {
    const children = await this.listSubagents(id, projectPath);
    if (!children.some(child => child.id === childId)) throw new Error("子代理不属于当前 Codex 会话");
    return projectCodexTurns(await this.loadTurns(childId)).snapshot();
  }

  async renameSession(id: string, projectPath: string, title: string): Promise<void> {
    await this.client.call("thread/name/set", { threadId: id, name: title });
    this.invalidate([projectPath]);
  }

  /** Codex 只支持归档：thread/list 默认不再返回，会话文件移到 archived_sessions。 */
  async deleteSession(id: string, projectPath: string): Promise<void> {
    await this.client.call("thread/archive", { threadId: id });
    this.invalidate([projectPath]);
  }

  /**
   * thread/fork 带 lastTurnId（含该轮）复制到新线程，原线程不变。
   * 新线程在发出第一条消息前不会出现在 thread/list 里。
   */
  async forkSession({ ref, turnIndex, turnCount, mode }: ForkParams): Promise<SessionSummary | null> {
    if ([...this.sessions.values()].some((session) => session.threadId === ref.id && session.isBusy)) {
      throw new Error("会话正在运行，请等本轮结束后再分叉");
    }
    const turns = await this.loadTurns(ref.id);
    // 历史投影里用户消息的 turnId 就是 codex 的 turn id
    const starts = projectCodexTurns(turns).snapshot()
      .filter(isTurnStartInput)
      .map((row) => turns.findIndex((turn) => turn.id === row.turnId));
    const start = starts[turnIndex];
    if (starts.length !== turnCount || start === undefined || start < 0) {
      throw new Error("会话记录与界面不一致，请重新打开会话后再试");
    }
    if (mode === "rewind" && turnIndex === 0) return null;
    // 同一轮可能有多条用户消息（运行中追加），分叉时取到下一轮之前
    const next = starts.find((value) => value > start) ?? turns.length;
    const last = mode === "rewind" ? start - 1 : next - 1;
    const lastTurnId = turns[last]?.id;
    if (!lastTurnId) throw new Error("找不到分叉位置");
    const { thread } = await this.client.call<{ thread: CodexThread }>("thread/fork", {
      threadId: ref.id,
      lastTurnId,
      excludeTurns: true,
    });
    const title = `分叉：${(await this.listSessions()).find((item) => item.id === ref.id)?.title ?? "未命名会话"}`;
    await this.client.call("thread/name/set", { threadId: thread.id, name: title }).catch(() => undefined);
    // 发送时由 CodexSession 重新 thread/resume
    await this.client.call("thread/unsubscribe", { threadId: thread.id }).catch(() => undefined);
    this.invalidate([ref.projectPath]);
    const summary = toSummary({ ...thread, name: title });
    return summary ?? { id: thread.id, agent: "codex", projectPath: ref.projectPath, title, createdAt: Date.now(), updatedAt: Date.now() };
  }

  async resumeCommand(sessionId: string): Promise<string[]> {
    const status = await this.getStatus();
    return [status.path ?? "codex", "resume", sessionId];
  }

  private invalidate(projectPaths: string[] = [], codexThreadIds?: string[]) {
    this.generation++;
    this.cache = null;
    this.loading = null;
    this.events.indexChanged(projectPaths, codexThreadIds);
  }

  startWatching() {
    if (this.watcher) return;
    try {
      const changed = new Set<string>();
      this.watcher = watch(join(CODEX_HOME, "sessions"), { recursive: true }, (_event, filename) => {
        if (filename && !filename.endsWith(".jsonl")) return;
        const threadId = filename && codexThreadIdFromPath(filename);
        if (threadId) changed.add(threadId);
        // 持续输出时也要送达，不能每次写入都把刷新推到下一轮。
        if (this.watchTimer) return;
        this.watchTimer = setTimeout(() => {
          this.watchTimer = null;
          const ids = [...changed];
          changed.clear();
          this.invalidate([], ids);
        }, HISTORY_CHANGE_WINDOW_MS);
      });
    } catch {
      // 没用过 codex 时目录不存在
    }
  }

  // ───────────────────────── 实时会话 ─────────────────────────

  hasSession(sessionKey: string): boolean {
    return this.sessions.has(sessionKey);
  }

  liveRows(sessionKey: string) {
    return this.sessions.get(sessionKey)?.liveRows();
  }

  async send(params: AgentSendParams): Promise<{ sessionKey: string }> {
    // 普通工具协议兼容不等于沙箱隔离已验证；所有研究入口在发送前单独准入。
    if (params.research) {
      const status = await this.getStatus();
      if (!isCodexResearchVersion(status.version)) throw new Error(`Codex ${status.version ?? '未知版本'} 尚未通过研究隔离验证，不能启动受限任务或降级为普通执行`);
    }
    const compact = /^\/compact\s*$/i.test(params.text);
    const review = /^\/review(?:\s|$)/i.test(params.text.trim());
    if ((compact || review) && ((params.images?.length ?? 0) > 0 || (params.files?.length ?? 0) > 0)) {
      throw new Error(`/${compact ? "compact" : "review"} 不能附带文件或图片`);
    }
    if (compact && !params.resumeSessionId && !this.sessions.get(params.sessionKey)?.threadId) {
      throw new Error("请先开始 Codex 会话，再使用 /compact");
    }
    let session = this.sessions.get(params.sessionKey);
    if (!session) {
      await this.client.ensureStarted();
      // 窗口刷新后会用新 key 续聊同一线程；保留旧绑定会把后续事件发给已消失的视图。
      const previous = params.resumeSessionId ? this.sessionForThread(params.resumeSessionId) : undefined;
      if (previous?.isBusy) throw new Error("该 Codex 会话正在运行，请等待完成后再续聊");
      if (previous) {
        previous.close(false);
        this.sessions.delete(previous.key);
      }
      session = new CodexSession(
        {
          client: this.client,
          emitRows: (key, ops) => this.events.rows(key, ops),
          emitState: (event) => this.events.state(event),
          emitTurnOutcome: (event) => this.events.turnOutcome?.(event),
          emitPermission: (event) => this.events.permission(event),
          emitPermissionResolved: (event) => this.events.permissionResolved(event),
          onThreadId: (created) => this.invalidate([created.projectPath]),
          onTurnCompleted: (done) => this.invalidate([done.projectPath]),
        },
        {
          key: params.sessionKey,
          projectPath: params.projectPath,
          ...(params.resumeSessionId ? { threadId: params.resumeSessionId } : {}),
          permissionMode: params.permissionMode,
          ...(params.model ? { model: params.model } : {}),
          ...(params.research ? { research: params.research } : {}),
        },
      );
      this.sessions.set(session.key, session);
      if (params.resumeSessionId) session.seedHistory(await this.loadTurns(params.resumeSessionId));
      session.emitState();
    } else {
      await session.configureResearch(params.research);
      if (session.permissionMode !== params.permissionMode) await session.setPermissionMode(params.permissionMode);
    }
    await session.configureHosted(params.research ? undefined : params.hosted);
    await session.configureContinuation(params.research ? undefined : params.ordinaryContinuation);
    session.configureMemory(params.research ? undefined : params.memorySnapshot);
    session.effort = params.effort || undefined;
    session.speed = params.codexSpeed;
    const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(params.text.trim());
    const skill = match && !["review", "compact"].includes(match[1]!.toLowerCase())
      ? (await this.listSkills(params.projectPath)).find((item) => item.name === match[1])
      : undefined;
    // 历史会话须先取得写入权，失败通过 chat:send 返回，输入框据此保留图文草稿。
    const waitForResume = session.needsResumeConfirmation(params.onNativeSession);
    const started = session.send(params.text, params.images, params.files, skill, params.executionTurnId, params.onNativeSession);
    if (waitForResume || readAsyncReply(params.text).length) await started;
    return { sessionKey: session.key };
  }

  private sessionForThread(threadId: unknown): CodexSession | undefined {
    if (typeof threadId !== "string") return undefined;
    for (const session of this.sessions.values()) {
      if (session.threadId === threadId) return session;
    }
    return undefined;
  }

  private onNotification(method: string, params: Record<string, unknown>) {
    if (method === "skills/changed") {
      this.skills.clear();
      for (const session of this.sessions.values()) {
        void this.listCommands(session.projectPath, session.key, session.threadId)
          .then((commands) => this.events.commands(session.key, commands));
      }
      return;
    }
    if (method === "thread/name/updated" || method === "thread/started" || method === "thread/archived") {
      this.invalidate();
    }
    if (method === "account/rateLimits/updated") {
      this.events.quotaStale("codex");
      return;
    }
    if (method === "serverRequest/resolved") {
      this.sessionForThread(params.threadId)?.resolveServerRequest(params.requestId as number | string);
      return;
    }
    const threadId = params.threadId ?? (isRecord(params.thread) ? params.thread.id : undefined);
    this.sessionForThread(threadId)?.handleNotification(method, params);
  }

  private onServerRequest(request: ServerRequest) {
    const session = this.sessionForThread(request.params.threadId);
    if (session?.handleServerRequest(request)) return;
    // 不认识或不属于任何会话的请求：拒绝，避免 app-server 一直等待
    if (request.method === "mcpServer/elicitation/request") {
      this.client.respond(request.id, { action: "decline", content: null, _meta: null });
    } else if (request.method.endsWith("requestApproval") || request.method.endsWith("Approval")) {
      this.client.respond(request.id, { decision: "decline" });
    } else {
      this.client.respondError(request.id, `HCode 不支持 ${request.method}`);
    }
  }

  private require(sessionKey: string): CodexSession {
    const session = this.sessions.get(sessionKey);
    if (!session) throw new Error("会话不存在或已关闭");
    return session;
  }

  async collaborationSourceReason(sessionId: string) {
    const session = this.sessionForThread(sessionId);
    return session ? session.collaborationSourceReason() : sourceCatalogReason(await readToolCatalog(this.client, sessionId));
  }
  async endResearch(sessionKey: string, mode: PermissionMode) {
    const session = this.require(sessionKey);
    await session.configureResearch(undefined);
    await session.setPermissionMode(mode);
  }

  async interrupt(sessionKey: string) {
    await this.sessions.get(sessionKey)?.interrupt();
  }

  async steer(sessionKey: string, params: ChatSteerParams): Promise<ChatSteerResult> {
    const session = this.require(sessionKey);
    // turn/steer 接受后即返回，不等提问结束；确认图片入队后再作答，未入队时答案仍要送达。
    const result = await session.steer(params.text, params.images, params.files);
    if (params.answer) session.respondPermission(params.answer.interactionId, params.answer.decision);
    return result;
  }

  setPermissionMode(sessionKey: string, mode: PermissionMode) {
    return this.require(sessionKey).setPermissionMode(mode);
  }

  setModel(sessionKey: string, model: string) {
    return this.require(sessionKey).setModel(model);
  }

  closeSession(sessionKey: string) {
    const session = this.sessions.get(sessionKey);
    if (!session || session.isBusy) return;
    session.close();
    this.sessions.delete(sessionKey);
  }

  respondPermission(interactionId: string, decision: PermissionDecision): boolean {
    for (const session of this.sessions.values()) {
      if (session.ownsInteraction(interactionId)) {
        session.respondPermission(interactionId, decision);
        return true;
      }
    }
    return false;
  }

  dispose() {
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.watcher?.close();
    this.client.dispose();
  }
}
