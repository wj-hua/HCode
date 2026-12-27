// 通过公开会话动作和真实 IPC 订阅复现独立子会话的身份、内容及状态同步。
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, type AgentKind, type ChatStateEvent, type ConversationRow, type SessionSummary } from "@hcode/shared/types";

const { invoke, listeners } = vi.hoisted(() => ({ invoke: vi.fn(), listeners: new Map<string, (event: unknown) => void>() }));
vi.mock("../bridge", () => ({ isRemote: false, remoteBridge: undefined, hcode: { invoke, on: (channel: string, listener: (event: unknown) => void) => { listeners.set(channel, listener); return () => listeners.delete(channel); } } }));
vi.mock("@/components/ui/toast.js", () => ({ toast: vi.fn() }));
vi.mock("@/useTheme.js", () => ({ applyTheme: vi.fn() }));
import { useAppStore } from "./appStore";

let sequence = 0;
let summary: SessionSummary;
let sessionKey: string;

function response(text: string): ConversationRow {
  return { kind: "assistantText", rowId: 1, turnId: "worker-turn", createdAt: 1, createdAtSeq: 1, text, state: "streaming" };
}

function emitState(state: ChatStateEvent["state"], extra: Partial<ChatStateEvent> = {}) {
  listeners.get("chat:state")!({ sessionKey, agent: summary.agent, projectPath: summary.projectPath, sessionId: summary.id, permissionMode: "default", state, ...extra });
}

function emitRows(text: string) {
  listeners.get("chat:rows")!({ sessionKey, ops: [{ op: "reset", rows: [response(text)] }] });
}

beforeEach(async () => {
  sequence++;
  summary = { id: `native-${sequence}`, agent: "agy", projectPath: "/project", title: "独立子会话", createdAt: 1, updatedAt: 2 };
  sessionKey = `worker-${sequence}`;
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  vi.stubGlobal("document", { hasFocus: () => true });
  vi.stubGlobal("window", { matchMedia: () => ({ addEventListener: () => {}, removeEventListener: () => {} }) });
  listeners.clear();
  invoke.mockReset();
  invoke.mockImplementation(async channel => {
    if (channel === "settings:get") return { ...DEFAULT_SETTINGS, notifyOnFinish: false };
    if (channel === "projects:list" || channel === "projects:takeExternalPaths" || channel === "sessions:takeExternalRequests" || channel === "agent:status" || channel === "sessions:list") return [];
    if (channel === "sessions:load") return { summary, rows: [response("旧历史")] };
    if (channel === "chat:close") return;
    throw new Error(`未配置的 IPC: ${channel}`);
  });
  useAppStore.setState({ conversations: {}, activeViewId: null, projects: [], sessions: {}, expanded: {}, permissions: {} });
  await useAppStore.getState().init();
  useAppStore.setState({ conversations: {}, activeViewId: null });
});

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("未打开另一端的新会话也能刷新列表，连续索引通知不会推迟刷新", async () => {
  vi.useFakeTimers();
  useAppStore.setState({ expanded: { [summary.projectPath]: true } });
  invoke.mockImplementation(async channel => {
    if (channel === "sessions:list") return [summary];
    if (channel === "projects:list") return [];
    throw new Error(`未配置的 IPC: ${channel}`);
  });
  emitState("running");
  emitRows("回复中");
  const changed = () => listeners.get("sessions:indexChanged")!({ projectPaths: [summary.projectPath] });
  changed();
  await vi.advanceTimersByTimeAsync(150);
  changed();
  await vi.advanceTimersByTimeAsync(50);
  expect(useAppStore.getState().sessions[summary.projectPath]).toEqual([summary]);
  expect(useAppStore.getState().conversations).toEqual({});
  expect(invoke.mock.calls.filter(([channel]) => channel === "sessions:list")).toHaveLength(1);
  changed();
  await vi.advanceTimersByTimeAsync(200);
  expect(invoke.mock.calls.filter(([channel]) => channel === "sessions:list")).toHaveLength(2);
});

it('后台任务在空闲会话和切换页面时保持详情，结束后同步清除运行数并保留结果', async () => {
  summary.agent = 'claude';
  const task = { id: 'test', description: '全量测试', status: 'running' as const };
  emitState('idle', { backgroundTasks: 1, backgroundTaskDetails: [task] });
  await useAppStore.getState().openSession(summary);
  expect(useAppStore.getState().conversations[summary.id]).toMatchObject({ runState: 'idle', backgroundTasks: 1, backgroundTaskDetails: [task] });
  useAppStore.getState().newChat('/other-project', 'claude');
  const result = { ...task, status: 'failed' as const, summary: '测试失败', outputFile: '/tmp/test.log' };
  emitState('idle', { backgroundTaskDetails: [result] });
  await useAppStore.getState().openSession(summary);
  expect(useAppStore.getState().conversations[summary.id]).toMatchObject({ runState: 'idle', backgroundTaskDetails: [result] });
  expect(useAppStore.getState().conversations[summary.id]!.backgroundTasks).toBeUndefined();
  expect(useAppStore.getState().conversations[summary.id]!.runStartedAt).toBeUndefined();
  emitState('idle', { backgroundTaskDetails: [] });
  expect(useAppStore.getState().conversations[summary.id]!.backgroundTaskDetails).toEqual([]);
});

it.each<AgentKind>(["claude", "codex", "agy"])("%s 子会话在独立打开后接收已有进度、流式追加和终态", async agent => {
  summary.agent = agent;
  emitRows("已生成");
  emitState("running", { model: "native-model" });
  await useAppStore.getState().openSession(summary);
  expect(useAppStore.getState().conversations[summary.id]).toMatchObject({ sessionKey, runState: "running", activeModel: "native-model", rows: [response("已生成")] });
  listeners.get("chat:rows")!({ sessionKey, ops: [{ op: "append", rowId: 1, field: "text", text: "，继续输出" }] });
  expect(useAppStore.getState().conversations[summary.id]!.rows[0]).toMatchObject({ text: "已生成，继续输出" });
  emitState("awaitingApproval");
  expect(useAppStore.getState().conversations[summary.id]!.runState).toBe("awaitingApproval");
  emitState("idle", { usage: { outputTokens: 42 } });
  expect(useAppStore.getState().conversations[summary.id]).toMatchObject({ runState: "idle", usage: { outputTokens: 42 } });
  expect(useAppStore.getState().conversations[summary.id]!.runStartedAt).toBeUndefined();
  expect(invoke.mock.calls.some(([channel]) => channel === "chat:send")).toBe(false);
});

it.each<AgentKind>(["claude", "codex", "agy"])("%s 下一轮保留上一轮性能指标，结束后统一更新，上下文仍实时变化", async agent => {
  summary.agent = agent;
  const metrics = { ttftMs: 5050, outputSpeedDurationMs: 70400, outputTokensPerSecond: 26.9, outputSpeedBasis: "activeTurn" as const };
  emitState("running", { usage: { ttftMs: 1000 } });
  await useAppStore.getState().openSession(summary);
  const usage = () => useAppStore.getState().conversations[summary.id]!.usage;
  expect(usage()?.ttftMs).toBeUndefined();
  emitState("idle", { usage: { contextUsedTokens: 47000, contextWindowTokens: 480000, ...metrics } });
  invoke.mockResolvedValueOnce(undefined);
  expect(await useAppStore.getState().send("下一轮")).toBe(true);
  expect(usage()).toMatchObject(metrics);
  emitState("running", { usage: { contextUsedTokens: 48000, contextWindowTokens: 480000 } });
  expect(usage()).toMatchObject({ contextUsedTokens: 48000, ...metrics });
  emitState("running", { usage: { contextUsedTokens: 49000, ttftMs: 2500 } });
  expect(usage()).toMatchObject({ contextUsedTokens: 49000, ...metrics });
  emitState("awaitingApproval", { usage: { ttftMs: 2500 } });
  expect(usage()).toMatchObject(metrics);
  // 同一原生会话换执行 key、切换页面时也不能丢掉上一轮指标。
  useAppStore.getState().newChat("/other-project", "claude");
  sessionKey = `${sessionKey}-continued`;
  emitState("running", { usage: { ttftMs: 2500 } });
  await useAppStore.getState().openSession(summary);
  expect(usage()).toMatchObject(metrics);
  const nextMetrics = { ttftMs: 2500, outputSpeedDurationMs: 10000, outputTokensPerSecond: 40, outputSpeedBasis: "response" as const };
  emitState("idle", { usage: nextMetrics });
  expect(usage()).toEqual(nextMetrics);
  // 失败回合缺少吞吐时，不能拼入上一轮的吞吐和耗时。
  emitState("running", { usage: {} });
  expect(usage()).toMatchObject(nextMetrics);
  emitState("error", { usage: { ttftMs: 700 } });
  expect(usage()).toEqual({ ttftMs: 700 });
});

it("历史读取未结束时立即显示流式内容，迟到的历史不能回退正文或状态", async () => {
  let finishHistory!: (result: unknown) => void;
  invoke.mockImplementationOnce(() => new Promise(resolve => { finishHistory = resolve; }));
  const opening = useAppStore.getState().openSession(summary);
  emitRows("最新正文");
  emitState("running");
  expect(useAppStore.getState().conversations[summary.id]).toMatchObject({ loading: false, runState: "running", rows: [response("最新正文")] });
  emitState("error", { error: "原生执行失败" });
  finishHistory({ summary, rows: [response("滞后的历史")] });
  await opening;
  expect(useAppStore.getState().conversations[summary.id]).toMatchObject({ loading: false, runState: "error", error: "原生执行失败", rows: [response("最新正文")] });
});

it("原生 ID 稍后确认时绑定已打开的历史视图，并保留 init 前收到的行", async () => {
  await useAppStore.getState().openSession(summary);
  emitState("running", { sessionId: undefined });
  emitRows("init 前输出");
  emitState("running");
  expect(useAppStore.getState().conversations[summary.id]).toMatchObject({ sessionKey, runState: "running", rows: [response("init 前输出")] });
  emitState("idle", { sessionId: undefined });
  expect(useAppStore.getState().conversations[summary.id]!.runState).toBe("idle");
});

it("已有实时内容时，历史读取失败不遮挡继续输出的子会话", async () => {
  let failHistory!: (error: Error) => void;
  invoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { failHistory = reject; }));
  const opening = useAppStore.getState().openSession(summary);
  emitState("running");
  emitRows("持续输出");
  failHistory(new Error("旧历史读取失败"));
  await opening;
  expect(useAppStore.getState().conversations[summary.id]).toMatchObject({ loading: false, runState: "running", rows: [response("持续输出")] });
  expect(useAppStore.getState().conversations[summary.id]!.loadError).toBeUndefined();
});

it("同名原生 ID 的其他 CLI 或项目不会接管当前页面", async () => {
  await useAppStore.getState().openSession(summary);
  emitRows("其他会话的正文");
  emitState("running", { agent: "codex" });
  emitState("running", { projectPath: "/another-project" });
  expect(useAppStore.getState().conversations[summary.id]).toMatchObject({ runState: "idle", rows: [response("旧历史")] });
  expect(useAppStore.getState().conversations[summary.id]!.sessionKey).toBeUndefined();
});

it("同一原生子会话再次委派时，独立页面跟随新的执行 key", async () => {
  emitRows("第一轮");
  emitState("idle");
  await useAppStore.getState().openSession(summary);
  const previousKey = sessionKey;
  sessionKey = `${sessionKey}-continued`;
  emitRows("第二轮");
  emitState("running");
  expect(useAppStore.getState().conversations[summary.id]).toMatchObject({ sessionKey, runState: "running", rows: [response("第二轮")] });
  listeners.get("chat:rows")!({ sessionKey: previousKey, ops: [{ op: "reset", rows: [response("旧连接迟到输出")] }] });
  await useAppStore.getState().openSession(summary);
  expect(useAppStore.getState().conversations[summary.id]!.rows).toEqual([response("第二轮")]);
});

it("关闭历史页面后重新打开，旧请求不能覆盖新页面", async () => {
  let finishOldHistory!: (result: unknown) => void;
  invoke.mockImplementationOnce(() => new Promise(resolve => { finishOldHistory = resolve; }));
  const firstOpening = useAppStore.getState().openSession(summary);
  await useAppStore.getState().closeActiveView();
  await useAppStore.getState().openSession(summary);
  finishOldHistory({ summary, rows: [response("已关闭页面的旧请求")] });
  await firstOpening;
  expect(useAppStore.getState().conversations[summary.id]!.rows).toEqual([response("旧历史")]);
});

it("没有实时来源时保留历史读取错误，不能伪装成空会话", async () => {
  invoke.mockRejectedValueOnce(new Error("历史文件不可读"));
  await useAppStore.getState().openSession(summary);
  expect(useAppStore.getState().conversations[summary.id]).toMatchObject({ loading: false, loadError: "历史文件不可读" });
});

it("切走再返回后仍显示最新错误终态，不重跑或截断子任务", async () => {
  await useAppStore.getState().openSession(summary);
  emitState("running");
  useAppStore.getState().newChat("/other-project", "claude");
  emitRows("已完成部分输出");
  emitState("error", { error: "输出超过限制" });
  await useAppStore.getState().openSession(summary);
  expect(useAppStore.getState().activeViewId).toBe(summary.id);
  expect(useAppStore.getState().conversations[summary.id]).toMatchObject({ sessionKey, runState: "error", error: "输出超过限制", rows: [response("已完成部分输出")] });
  expect(invoke.mock.calls.filter(([channel]) => channel === "sessions:load")).toHaveLength(1);
  expect(invoke.mock.calls.some(([channel]) => channel === "chat:send" || channel === "chat:interrupt")).toBe(false);
});

it("重新打开历史时恢复持久化用量，实时快照仍优先于旧历史统计", async () => {
  const usage = { outputTokens: 100, ttftMs: 200, outputSpeedDurationMs: 1000,
    outputTokensPerSecond: 100, outputSpeedBasis: "activeTurn" as const };
  invoke.mockImplementation(async channel => {
    if (channel === "sessions:load") return { summary, rows: [response("历史")], usage };
    throw new Error(`未配置的 IPC: ${channel}`);
  });
  await useAppStore.getState().openSession(summary);
  expect(useAppStore.getState().conversations[summary.id]?.usage).toEqual(usage);
  emitState("idle", { usage: { ...usage, outputTokens: 200 } });
  await useAppStore.getState().openSession(summary);
  expect(useAppStore.getState().conversations[summary.id]?.usage?.outputTokens).toBe(200);
});

it("打开历史或实时会话时展示并沿用该会话自身的模型与思考强度，而非全局默认模型", async () => {
  useAppStore.setState({
    settings: {
      ...DEFAULT_SETTINGS,
      notifyOnFinish: false,
      defaultModels: { ...DEFAULT_SETTINGS.defaultModels, agy: "gemini-4-argon", codex: "gpt-default" },
      defaultModelModes: { ...DEFAULT_SETTINGS.defaultModelModes, agy: "lastSelected" },
      lastSelectedModels: { agy: "gemini-4-argon" },
      defaultEfforts: { ...DEFAULT_SETTINGS.defaultEfforts, agy: "high", codex: "low" },
    },
    models: {
      agy: [
        { value: "", label: "默认模型", efforts: ["low", "medium", "high"] },
        { value: "gemini-4-argon", label: "Gemini 4 Argon", efforts: ["low", "medium", "high"] },
        { value: "gemini-4-carbon", label: "Gemini 4 Carbon", efforts: ["low", "medium", "high"] },
      ],
    },
  });

  // 1) 历史 agy 会话（模型列表已就绪）：应恢复为 carbon / medium，而非 argon / high
  invoke.mockImplementationOnce(async (channel) => {
    if (channel === "sessions:load") return { summary, rows: [response("历史")], model: "gemini-4-carbon-medium" };
    throw new Error(`未配置的 IPC: ${channel}`);
  });
  await useAppStore.getState().openSession(summary);
  expect(useAppStore.getState().conversations[summary.id]).toMatchObject({
    model: "gemini-4-carbon",
    effort: "medium",
    activeModel: "gemini-4-carbon-medium",
  });

  // 2) 远程/实时会话仅有 chat:state 尚无行（如 H5 chat:live 后点击任务列表）：立即展示 carbon / medium
  const liveSummary: SessionSummary = { ...summary, id: `${summary.id}-live` };
  const liveKey = `${sessionKey}-live`;
  listeners.get("chat:state")!({
    sessionKey: liveKey,
    agent: "agy",
    projectPath: liveSummary.projectPath,
    sessionId: liveSummary.id,
    permissionMode: "default",
    state: "idle",
    model: "gemini-4-carbon-medium",
  });
  invoke.mockImplementationOnce(async (channel) => {
    if (channel === "sessions:load") return { summary: liveSummary, rows: [response("实时历史")], model: "gemini-4-carbon-medium" };
    throw new Error(`未配置的 IPC: ${channel}`);
  });
  await useAppStore.getState().openSession(liveSummary);
  expect(useAppStore.getState().conversations[liveSummary.id]).toMatchObject({
    model: "gemini-4-carbon",
    effort: "medium",
    activeModel: "gemini-4-carbon-medium",
  });

  // 3) 历史 codex 会话：恢复历史模型和思考强度
  const codexSummary: SessionSummary = { ...summary, id: `${summary.id}-codex`, agent: "codex" };
  invoke.mockImplementationOnce(async (channel) => {
    if (channel === "sessions:load") return { summary: codexSummary, rows: [response("历史")], model: "gpt-6.1-sol", effort: "high" };
    throw new Error(`未配置的 IPC: ${channel}`);
  });
  await useAppStore.getState().openSession(codexSummary);
  expect(useAppStore.getState().conversations[codexSummary.id]).toMatchObject({
    model: "gpt-6.1-sol",
    effort: "high",
    activeModel: "gpt-6.1-sol",
  });

  // 4) 历史加载期间用户手动改了模型时，迟到的历史结果不能覆盖用户选择
  const manualSummary: SessionSummary = { ...summary, id: `${summary.id}-manual` };
  let finishLoad!: (result: unknown) => void;
  invoke.mockImplementationOnce(() => new Promise((resolve) => { finishLoad = resolve; }));
  const opening = useAppStore.getState().openSession(manualSummary);
  invoke.mockResolvedValueOnce(useAppStore.getState().settings);
  await useAppStore.getState().setModel("gemini-4-argon");
  finishLoad({ summary: manualSummary, rows: [response("历史")], model: "gemini-4-carbon-medium" });
  await opening;
  expect(useAppStore.getState().conversations[manualSummary.id]?.model).toBe("gemini-4-argon");

  // 5) 模型列表尚未加载时先打开历史 agy 会话，待 loadModels 完成后自动归并出基础模型与思考强度
  const deferredSummary: SessionSummary = { ...summary, id: `${summary.id}-deferred` };
  useAppStore.setState((state) => ({ models: { ...state.models, agy: undefined } }));
  invoke.mockImplementationOnce(async (channel) => {
    if (channel === "sessions:load") return { summary: deferredSummary, rows: [response("历史")], model: "gemini-4-hydrogen-high" };
    throw new Error(`未配置的 IPC: ${channel}`);
  });
  await useAppStore.getState().openSession(deferredSummary);
  expect(useAppStore.getState().conversations[deferredSummary.id]).toMatchObject({
    model: "gemini-4-hydrogen-high",
    effort: "",
  });
  invoke.mockResolvedValueOnce([
    { value: "", label: "默认模型", efforts: ["low", "medium", "high"] },
    { value: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", efforts: ["low", "medium", "high"] },
  ]);
  await useAppStore.getState().loadModels("agy");
  expect(useAppStore.getState().conversations[deferredSummary.id]).toMatchObject({
    model: "gemini-4-hydrogen",
    effort: "high",
  });
});

it("只更新变更的外部 Codex 标签页，连续写入合并，最终答复和标题一起出现", async () => {
  summary.agent = "codex";
  await useAppStore.getState().openSession(summary);
  vi.useFakeTimers();
  const changed = (id: string) => listeners.get("sessions:indexChanged")!({ projectPaths: [], codexThreadIds: [id] });
  const loads = () => invoke.mock.calls.filter(([channel]) => channel === "sessions:load").length;
  changed("unrelated");
  await vi.advanceTimersByTimeAsync(200);
  expect(loads()).toBe(1);
  summary = { ...summary, title: "评审结果" };
  changed("unrelated");
  changed(summary.id);
  changed(summary.id);
  await vi.advanceTimersByTimeAsync(200);
  expect(loads()).toBe(2);
  expect(useAppStore.getState().conversations[summary.id]?.title).toBe("评审结果");
  emitState("running");
  emitRows("本地续聊");
  changed(summary.id);
  await vi.advanceTimersByTimeAsync(200);
  expect(loads()).toBe(2);
  expect(useAppStore.getState().conversations[summary.id]?.rows).toEqual([response("本地续聊")]);
});

it("首次读取期间写入的外部最终答复不会被漏掉", async () => {
  summary.agent = "codex";
  vi.useFakeTimers();
  const first = Promise.withResolvers<unknown>();
  invoke.mockReturnValueOnce(first.promise);
  const opening = useAppStore.getState().openSession(summary);
  listeners.get("sessions:indexChanged")!({ projectPaths: [], codexThreadIds: [summary.id] });
  await vi.advanceTimersByTimeAsync(200);
  invoke.mockResolvedValueOnce({ summary, rows: [response("完整答复")] });
  first.resolve({ summary, rows: [response("中间进度")] });
  await opening;
  await vi.advanceTimersByTimeAsync(200);
  expect(useAppStore.getState().conversations[summary.id]?.rows).toEqual([response("完整答复")]);
});

it("后台桌面通知默认屏蔽子会话的完成与出错，保留审批通知，开启开关后恢复通知", async () => {
  const notifications: { title: string; body?: string }[] = [];
  class MockNotification {
    onclick: (() => void) | null = null;
    constructor(title: string, options?: { body?: string }) {
      notifications.push({ title, body: options?.body });
    }
  }
  vi.stubGlobal("Notification", MockNotification);
  vi.stubGlobal("document", { hasFocus: () => false });
  useAppStore.setState((state) => ({
    settings: { ...state.settings, notifyOnFinish: true, notifySubSessions: false, notificationSound: "none" },
  }));

  await useAppStore.getState().openSession(summary);
  emitState("running", { subSession: true });
  listeners.get("permission:requested")!({
    sessionKey,
    interactionId: "perm-1",
    toolUseId: "tool-1",
    toolName: "Bash",
    input: {},
    title: "运行测试",
    canAllowForSession: false,
  });
  emitState("idle", { subSession: true });
  emitState("running", { subSession: true });
  emitState("error", { subSession: true, error: "子会话失败" });
  await vi.waitFor(() => expect(notifications).toHaveLength(1));
  expect(notifications[0]?.title).toContain("等待审批");

  // 主会话（非子会话）正常通知。
  emitState("running");
  emitState("idle");
  await vi.waitFor(() => expect(notifications).toHaveLength(2));
  expect(notifications[1]?.title).toContain("已完成");

  // 开启子会话通知后，子会话的完成与出错均发送桌面通知。
  useAppStore.setState((state) => ({
    settings: { ...state.settings, notifySubSessions: true },
  }));
  emitState("running", { subSession: true });
  emitState("idle", { subSession: true });
  emitState("running", { subSession: true });
  emitState("error", { subSession: true, error: "子会话报错" });
  await vi.waitFor(() => expect(notifications).toHaveLength(4));
  expect(notifications[2]?.title).toContain("已完成");
  expect(notifications[3]?.title).toContain("运行出错");
});
