// 第三方 API 普通会话。按回合冻结工具权限，仅沿用本渠道成功的对话文本。
import { AGENTS } from "../../../shared/agents.js";
import { ApiTools } from "./tools.js";
import { modelConfig } from "../../../shared/apiChannels.js";
import { randomUUID } from "node:crypto";
import type { AgentProvider, AgentEvents, AgentSendParams } from "../types.js";
import type { AgentStatus, ChatUsage, PermissionDecision } from "../../../shared/types.js";
import { ChannelStore } from "./channels.js";
import { ApiHistory, project, summary, type History } from "./history.js";
import { ApiRequestError, complete } from "./client.js";
import type { ChatProjector } from "../chatProjector.js";
interface Live {
  history: History;
  rows: ChatProjector;
  control?: AbortController;
  tools?: ApiTools;
}
function checkMode(mode: string) {
  if (!AGENTS.api.permissionModes.some((option) => option.mode === mode)) throw Error("无效的 API 权限");
}
export class ApiAgent implements AgentProvider {
  readonly kind = "api";
  private live = new Map<string, Live>();
  constructor(
    private events: AgentEvents,
    private store: ChannelStore,
    private history: ApiHistory,
  ) {}
  async getStatus(): Promise<AgentStatus> {
    try {
      const count = this.store.list().length;
      return { kind: this.kind, found: count > 0, error: count ? undefined : "请在设置 → 模型提供商添加渠道" };
    } catch {
      return { kind: this.kind, found: false, error: "无法读取加密渠道配置" };
    }
  }
  async listModels() {
    return this.store.list().flatMap((channel) =>
      channel.models.map((model) => {
        const { name, efforts } = modelConfig(channel, model);
        return {
          value: channel.id + "/" + model,
          label: channel.name + " · " + name,
          providerName: channel.name,
          modelName: name,
          efforts,
        };
      }),
    );
  }
  listSessions() {
    return this.history.list();
  }
  async loadSession(id: string, path: string) {
    const history = await this.history.load(id, path);
    const last = history.turns.at(-1);
    return {
      rows: project(history).snapshot(),
      summary: summary(history),
      model: last?.model,
      effort: last?.effort,
      usage: last?.usage,
    };
  }
  private checkIdle(id: string) {
    if ([...this.live.values()].some((session) => session.history.id === id && session.control)) throw Error("API 会话仍在运行");
  }
  async renameSession(id: string, path: string, title: string) {
    const history = await this.history.load(id, path);
    this.checkIdle(id);
    await this.history.save({ ...history, title });
  }
  async deleteSession(id: string, path: string) {
    this.checkIdle(id);
    await this.history.remove(id, path);
  }
  async resumeCommand(): Promise<string[]> {
    throw Error("自定义 API 会话请在 HCode 内继续");
  }

  /** 持久化身份后才发请求。渠道切换必须新建会话，避免历史被转交给另一家。 */
  async send(params: AgentSendParams) {
    checkMode(params.permissionMode);
    if (params.research || (params.hosted && (params.onNativeSession || params.permissionMode === "chat")))
      throw Error("当前 API 会话不允许挂载这些工具");
    if (params.images?.length || params.files?.length) throw Error("自定义 API 暂只发送文本，请使用 Harness 处理附件");
    const { sessionKey, projectPath, resumeSessionId, effort } = params;
    const previous = this.live.get(sessionKey);
    if (
      previous &&
      (previous.history.projectPath !== projectPath || (resumeSessionId && previous.history.id !== resumeSessionId))
    )
      throw Error("会话身份不匹配");
    const id = previous?.history.id ?? resumeSessionId;
    const now = Date.now();
    const history: History = id
      ? await this.history.load(id, projectPath)
      : {
          id: randomUUID(),
          projectPath,
          title: params.text.trim().slice(0, 80),
          createdAt: now,
          updatedAt: now,
          turns: [],
        };
    this.checkIdle(history.id);
    const last = history.turns.at(-1)?.model;
    const selection = params.model ?? last ?? "";
    const { channel, model } = this.store.resolve(selection);
    if (last && !last.startsWith(channel.id + "/")) throw Error("切换渠道会转发已有记录，请新建会话");
    if (effort && !modelConfig(channel, model).efforts.includes(effort)) throw Error("渠道未声明该思考强度");
    const rows = project(history);
    const control = new AbortController();
    const live = { rows, history, control };
    this.live.set(sessionKey, live);
    rows.beginUserTurn(params.text, now);
    rows.updateProgress({ phase: "waiting" });
    history.turns.push({ at: now, prompt: params.text, text: "", model: selection, effort });
    history.updatedAt = now;
    try {
      await this.history.save(history);
      await params.onNativeSession?.(history.id);
    } catch (error) {
      this.live.delete(sessionKey);
      throw error;
    }
    this.events.rows(sessionKey, [{ op: "reset", rows: rows.snapshot() }]);
    rows.drain();
    this.state(params, history, "running");
    void this.run(live, params, channel, model);
    return { sessionKey };
  }
  private state(
    params: AgentSendParams,
    history: History,
    state: "running" | "idle" | "error",
    error?: string,
    usage?: ChatUsage,
  ) {
    this.events.state({
      sessionKey: params.sessionKey,
      agent: this.kind,
      sessionId: history.id,
      projectPath: history.projectPath,
      model: history.turns.at(-1)?.model,
      permissionMode: params.permissionMode,
      state,
      error,
      usage,
    });
  }
  private async run(live: Live, params: AgentSendParams, channel: Parameters<typeof complete>[0]["channel"], model: string) {
    const { rows, history, control } = live;
    const { sessionKey } = params;
    const entry = history.turns.at(-1)!;
    const messages = history.turns
      .filter((item) => item.end && !item.error && !item.cancelled)
      .flatMap((item) => [
        { role: "user" as const, content: item.prompt },
        { role: "assistant" as const, content: item.text },
      ]);
    const signal = control!.signal;
    try {
      signal.throwIfAborted();
      live.tools = new ApiTools({
        sessionKey,
        events: this.events,
        rows,
        entry,
        signal,
        mode: params.permissionMode,
        root: history.projectPath,
      });
      entry.usage = await complete({
        tools: await live.tools.catalog(params.hosted),
        system: params.hosted?.instructions,
        channel,
        model,
        effort: params.effort,
        signal,
        messages: [...messages, { role: "user", content: entry.prompt }],
        onProgress: (change) => {
          if (change.step !== undefined) entry.steps = change.step;
          if (change.outputTokens !== undefined) entry.usage = { outputTokens: change.outputTokens };
          rows.updateProgress(change);
          const ops = rows.drain();
          if (ops.length) this.events.rows(sessionKey, ops);
        },
        onText: (text) => {
          entry.text += text;
          rows.delta(text);
          this.events.rows(sessionKey, rows.drain());
        },
      });
      signal.throwIfAborted();
      if (!entry.text) throw new ApiRequestError("模型没有返回文本");
    } catch (error) {
      if (signal.aborted) entry.cancelled = true;
      else entry.error = error instanceof ApiRequestError ? error.message : "API 请求未完成，请检查模型、凭据及协议";
    }
    live.tools = undefined;
    control!.abort();
    entry.end = history.updatedAt = Date.now();
    try {
      await this.history.save(history);
    } catch {
      entry.error = "API 会话保存失败，请检查磁盘";
    }
    live.control = undefined;
    const outcome = entry.error ? "failed" : entry.cancelled ? "cancelled" : "succeeded";
    if (entry.error) rows.failTurn(entry.error, entry.end);
    else rows.closeTurn(entry.end, entry.cancelled ? "completedInterrupted" : "completedSuccess");
    this.events.turnOutcome?.({
      agent: this.kind,
      sessionKey,
      executionTurnId: params.executionTurnId!,
      nativeSessionId: history.id,
      outcome,
      text: entry.text,
      error: entry.error,
      usage: entry.usage,
    });
    if (this.live.get(sessionKey) === live) {
      this.events.rows(sessionKey, rows.drain());
      this.state(params, history, entry.error ? "error" : "idle", entry.error, entry.usage);
    }
    this.events.indexChanged([history.projectPath]);
  }
  hasSession(key: string) {
    return this.live.has(key);
  }
  liveRows(key: string) {
    return this.live.get(key)?.rows.snapshot();
  }
  async interrupt(key: string) {
    this.live.get(key)?.control?.abort();
  }
  async setPermissionMode(key: string, mode: string) {
    checkMode(mode);
    if (this.live.get(key)?.control) throw Error("请先停止当前 API 回合再修改权限");
  }
  async setModel(_key: string, model: string) {
    this.store.resolve(model);
  }
  closeSession(key: string) {
    this.live.get(key)?.control?.abort();
    this.live.delete(key);
  }
  respondPermission(interactionId: string, decision: PermissionDecision) {
    for (const live of this.live.values()) if (live.tools?.respond(interactionId, decision)) return true;
    return false;
  }
  startWatching() {} // 会话仅由本进程维护，在持久化后通知索引。
  dispose() {
    for (const key of this.live.keys()) this.closeSession(key);
  }
}
