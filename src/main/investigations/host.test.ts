// 闭环测试。真实 Unix socket、授权、执行锁、注册表和 Codex 会话，仅 app-server 传输为替身，不启动 CLI 或模型。
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { exchange } from "./testSocket.js";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExternalSessionRequest } from "../../shared/externalLinks.js";
import type { PermissionRequestEvent } from "../../shared/types.js";

const native = vi.hoisted(() => ({
  instance: null as EventEmitter | null,
  requests: [] as { method: string; params: Record<string, unknown> }[],
  responses: [] as { id: number | string; result: unknown }[],
  modelAvailable: true, efforts: ["low", "high"], threads: 0, turns: 0, cwd: "", hold: "", release: undefined as (() => void) | undefined, fail: "",
}));
vi.mock("../agents/codex/appServerClient.js", () => ({
  AppServerClient: class extends EventEmitter {
    readonly running = true;
    constructor() { super(); native.instance = this; }
    async ensureStarted() {}
    async call(method: string) {
      if (method === "model/list") return { data: [
        { model: "global", displayName: "全局", isDefault: true },
        { model: "coding", displayName: "编码", hidden: !native.modelAvailable,
          supportedReasoningEfforts: native.efforts.map(reasoningEffort => ({ reasoningEffort })) },
        { model: "hidden", hidden: true },
      ] };
      return { data: [], nextCursor: null };
    }
    respond(id: number | string, result: unknown) { native.responses.push({ id, result }); }
    dispose() {}
    async request(method: string, params: Record<string, unknown>) {
      native.requests.push({ method, params });
      if (native.hold === method) await new Promise<void>(resolve => { native.release = resolve; });
      if (native.fail === method) throw new Error("模拟失败");
      if (method === "thread/start") return { thread: { id: `thread-${++native.threads}` }, model: "test" };
      if (method === "thread/resume") return { model: "test" };
      if (method === "thread/read") return { thread: { id: params.threadId, cwd: native.cwd, status: { type: "idle" } } };
      if (method === "turn/start") return { turn: { id: `turn-${++native.turns}` } };
      if (method === "turn/interrupt") {
        queueMicrotask(() => complete("interrupted", String(params.threadId), String(params.turnId)));
        return {};
      }
      if (method === "thread/unsubscribe") return {};
      throw new Error(`未配置的 app-server 请求: ${method}`);
    }
  },
}));
import { CodexAgent } from "../agents/codex/codexAgent.js";
import { AgentRegistry } from "../agents/registry.js";
import type { AgentEvents, AgentProvider } from "../agents/types.js";
import { SessionExecutionService } from "../sessions/sessionExecutionService.js";
import { InvestigationRunner } from "./sessionRunner.js";
import { InvestigationHost } from "./host.js";

const REPLY_TEXT = "根因是空指针";
function notify(method: string, params: Record<string, unknown>) {
  native.instance!.emit("notification", method, params);
}
function complete(status = "completed", threadId = `thread-${native.threads}`, id = `turn-${native.turns}`, text = REPLY_TEXT) {
  if (text) notify("item/completed", { threadId, turnId: id, item: { id: `answer-${id}`, type: "agentMessage", phase: "final_answer", text } });
  notify("turn/completed", { threadId, turn: { id, status } });
}

function createHost(root: string) {
  const conversationPath = join(root, "conversation");
  const opened: ExternalSessionRequest[] = [];
  const permissions: PermissionRequestEvent[] = [];
  const window = { ready: true };
  let runner!: InvestigationRunner;
  const events: AgentEvents = {
    turnOutcome: event => execution.acceptOutcome(event),
    rows: () => {}, commands: () => {}, permissionResolved: () => {}, indexChanged: () => {}, quotaStale: () => {},
    state: event => {
      agents.observeState(event);
      if (event.sessionId) execution.observeIdentity(event.sessionKey, event.agent, event.sessionId);
    },
    permission: event => { if (!runner.handlePermission(event)) permissions.push(event); },
  };
  const codex = new CodexAgent(events, () => ({}), () => "codex", "test");
  // 历史列表会探测本机 CLI，此处固定为空，以便检查未入索引的新会话。
  vi.spyOn(codex, "getStatus").mockResolvedValue({ kind: "codex", found: true, path: "/mock/codex" });
  vi.spyOn(codex, "listSessions").mockResolvedValue([]);
  const unused = { hasSession: () => false, listSessions: async () => [], respondPermission: () => false, dispose: () => {} } as unknown as AgentProvider;
  const agents = new AgentRegistry({ claude: unused, agy: unused, codex });
  const execution = new SessionExecutionService({
    prepare: async params => params, send: params => agents.send(params),
    interrupt: async key => { await agents.bySessionKey(key)?.interrupt(key); },
    failedToSend: () => {}, finishedSending: () => {},
  });
  runner = new InvestigationRunner({
    execution, agents, conversationPath, platform: "darwin", windowReady: () => window.ready,
    openSession: request => opened.push(request),
  });
  return { runner, host: new InvestigationHost(runner, root), agents, execution, conversationPath, opened, permissions, window };
}

let root: string;
let project: string;
let context: ReturnType<typeof createHost>;
type Grant = Awaited<ReturnType<InvestigationHost["enable"]>>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hcg-"));
  project = join(root, "project");
  mkdirSync(project);
  Object.assign(native, { requests: [], responses: [], modelAvailable: true, efforts: ["low", "high"],
    threads: 0, turns: 0, cwd: project, hold: "", release: undefined, fail: "" });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  context = createHost(root);
});
afterEach(() => {
  native.release?.();
  context.host.revoke();
  context.agents.dispose();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true });
});

const failure = (code: string) => ({ ok: false, version: 1, code });
const scope = (grant: Grant) => ({ version: 1, token: grant.token, revision: grant.revision, projectPath: project });
const sendBody = (grant: Grant, extra: object = {}) =>
  ({ ...scope(grant), op: "send", requestId: randomUUID(), policy: "diagnose_first", text: "排查登录失败", ...extra });
const getBody = (grant: Grant, requestId: string, projectPath = project) =>
  ({ ...scope(grant), op: "get", requestId, projectPath });
const methods = (name: string) => native.requests.filter(item => item.method === name);
const started = (count: number) => vi.waitFor(() => expect(native.turns).toBe(count));
const enable = (allowFix = false) => context.host.enable({ source: "codex", allowFix, model: "coding" });

async function finished(grant: Grant, requestId: string, projectPath = project) {
  return vi.waitFor(async () => {
    const reply = await exchange(grant, getBody(grant, requestId, projectPath));
    expect(reply.state).not.toBe("running");
    return reply;
  });
}

it("默认关闭，不预选项目，状态不含令牌和项目清单，撤销立即关闭入口", async () => {
  expect(context.host.status()).toBeNull();
  await expect(context.host.enable({ source: "codex", projectPath: project, allowFix: false, model: "coding" })).rejects.toThrow();
  await expect(context.host.enable({ model: "coding" })).rejects.toThrow();
  const grant = await enable();
  expect(statSync(dirname(grant.socket)).mode & 0o777).toBe(0o700);
  expect(statSync(grant.socket).mode & 0o777).toBe(0o600);
  expect(context.host.status()).not.toHaveProperty("token");
  expect(context.host.status()).not.toHaveProperty("projectPath");
  expect(grant).not.toHaveProperty("projectPath");
  expect(await exchange(grant, { version: 1, token: grant.token, op: "status" }))
    .toEqual({ ok: true, version: 1, revision: grant.revision, projectPath: null, allowFix: false });
  context.host.revoke("/other");
  expect(context.host.status()?.revision).toBe(grant.revision);
  context.host.revoke();
  expect(context.host.status()).toBeNull();
  expect(existsSync(dirname(grant.socket))).toBe(false);
});

it("本机明确指定编码模型，缺失、不可见和默认占位都不能触发授权或回退", async () => {
  const config = { source: "codex", allowFix: false };
  for (const model of [undefined, "", " ", "hidden", "removed"]) {
    await expect(context.host.enable({ ...config, model })).rejects.toThrow();
    expect(context.host.status()).toBeNull();
  }
  const grant = await enable();
  expect(context.host.status()?.model).toBe("coding");
  expect(await exchange(grant, { version: 1, token: grant.token, op: "status" })).not.toHaveProperty("model");
  expect(native.requests).toEqual([]);
});

it("启用前重新核对已缓存的模型，不能授权已下线的模型", async () => {
  const provider = context.agents.get("codex");
  expect(await provider.listModels()).toContainEqual(expect.objectContaining({ value: "coding" }));
  native.modelAvailable = false;
  await expect(enable()).rejects.toThrow("模型不可用");
  expect(context.host.status()).toBeNull();
  expect(native.requests).toEqual([]);
});

it("启用时按当前编码模型核对推理强度，拒绝失效档位且不回退到默认值", async () => {
  const config = { source: "codex", model: "coding", allowFix: false, effort: "high" };
  const grant = await context.host.enable(config);
  expect(context.host.status()?.effort).toBe("high");
  expect(await exchange(grant, { version: 1, token: grant.token, op: "status" })).not.toHaveProperty("effort");
  expect(await exchange(grant, sendBody(grant, { effort: "low" }))).toEqual(failure("invalid_request"));
  native.efforts = ["low"];
  await expect(context.host.enable(config)).rejects.toThrow("推理强度");
  expect(context.host.status()).toBeNull();
  for (const effort of ["", " low ", null, 1]) await expect(context.host.enable({ ...config, effort })).rejects.toThrow();
  await expect(context.host.enable({ ...config, model: "global", effort: "low" })).rejects.toThrow("推理强度");
  expect(native.requests).toHaveLength(0);
});

it("模型目录不可用或核对时撤权不创建可用授权", async () => {
  const catalog = vi.spyOn(context.agents.get("codex"), "listModels");
  catalog.mockResolvedValueOnce([{ value: "", label: "默认模型" }]);
  await expect(enable()).rejects.toThrow();
  const loading = Promise.withResolvers<Array<{ value: string; label: string }>>();
  catalog.mockReturnValueOnce(loading.promise);
  const pending = enable();
  context.host.revoke();
  loading.resolve([{ value: "coding", label: "编码" }]);
  await expect(pending).rejects.toThrow();
  expect(context.host.status()).toBeNull();
  expect(native.requests).toEqual([]);
});

it("以强制只读发送一次，立即返回 running，完成后回查原生会话和结论", async () => {
  const grant = await enable();
  const body = sendBody(grant);
  const base = { ok: true, version: 1, requestId: body.requestId, revision: grant.revision, projectPath: project };
  expect(await exchange(grant, body)).toEqual({ ...base, state: "running", sessionId: null, summary: null });
  await started(1);
  expect(await exchange(grant, body)).toEqual(failure("duplicate"));
  expect(await exchange(grant, { ...body, requestId: body.requestId.toUpperCase() })).toEqual(failure("duplicate"));
  expect(await exchange(grant, sendBody(grant))).toEqual(failure("busy"));
  expect(await exchange(grant, getBody(grant, body.requestId))).toEqual({ ...base, state: "running", sessionId: "thread-1", summary: null });
  expect(methods("thread/start")[0]!.params).toMatchObject({ cwd: project, sandbox: "read-only", model: "coding" });
  expect(methods("thread/start")[0]!.params).not.toHaveProperty("dynamicTools");
  expect(methods("turn/start")[0]!.params).toMatchObject({ model: "coding", sandboxPolicy: { type: "readOnly", networkAccess: false } });
  expect(methods("turn/start")[0]!.params).not.toHaveProperty("effort");
  expect(await context.agents.allSessions()).toEqual([expect.objectContaining({ id: "thread-1", projectPath: project, title: "排查登录失败" })]);
  complete();
  expect(await finished(grant, body.requestId)).toEqual({ ...base, state: "succeeded", sessionId: "thread-1", summary: REPLY_TEXT });
  expect(await exchange(grant, body)).toEqual(failure("duplicate"));
  expect(native.turns).toBe(1);
});

it("只续接同一授权内同策略已成功的会话，保留推理强度，新授权不继承", async () => {
  const grant = await context.host.enable({ source: "codex", model: "coding", allowFix: true, effort: "high" });
  const first = sendBody(grant);
  await exchange(grant, first);
  await started(1);
  complete();
  await finished(grant, first.requestId);
  const rejected = sendBody(grant, { resumeSessionId: "user-private" });
  expect(await exchange(grant, rejected)).toEqual(failure("conflict"));
  expect(await exchange(grant, getBody(grant, rejected.requestId))).toEqual(failure("not_found"));
  expect(await exchange(grant, sendBody(grant, { resumeSessionId: "thread-1", policy: "fix_ready" }))).toEqual(failure("conflict"));
  const next = sendBody(grant, { resumeSessionId: "thread-1", text: "继续" });
  expect(await exchange(grant, next)).toMatchObject({ state: "running", sessionId: "thread-1" });
  await started(2);
  expect(methods("thread/resume")).toHaveLength(1);
  expect(methods("thread/resume")[0]!.params).not.toHaveProperty("model");
  expect(methods("turn/start")[1]!.params).not.toHaveProperty("model");
  expect(methods("turn/start").map(request => request.params.effort)).toEqual(["high", "high"]);
  expect(methods("thread/resume")[0]!.params).toMatchObject({ threadId: "thread-1", sandbox: "read-only" });
  complete();
  expect(await finished(grant, next.requestId)).toMatchObject({ state: "succeeded", sessionId: "thread-1" });
  const renewed = await enable(true);
  expect(await exchange(renewed, getBody(renewed, next.requestId))).toEqual(failure("not_found"));
  expect(await exchange(renewed, sendBody(renewed, { resumeSessionId: "thread-1" }))).toEqual(failure("conflict"));
  expect(native.turns).toBe(2);
});

it("无需侧栏登记即可按项目派发，回执和续接隔离，移除项目不恢复旧结果", async () => {
  const grant = await enable();
  const other = join(root, "other");
  mkdirSync(other);
  const first = sendBody(grant);
  await exchange(grant, first);
  await started(1);
  context.host.revoke(other);
  expect(await exchange(grant, getBody(grant, first.requestId, other))).toEqual(failure("not_found"));
  expect(await exchange(grant, sendBody(grant, { projectPath: other }))).toEqual(failure("busy"));
  complete();
  expect(await finished(grant, first.requestId)).toMatchObject({ sessionId: "thread-1", state: "succeeded" });
  expect(await exchange(grant, sendBody(grant, { projectPath: other, resumeSessionId: "thread-1" })))
    .toEqual(failure("conflict"));

  native.cwd = other;
  const second = { ...first, projectPath: other };
  expect(await exchange(grant, second)).toMatchObject({ state: "running", projectPath: other });
  await started(2);
  expect(methods("thread/start")[1]!.params.cwd).toBe(other);
  expect(await exchange(grant, second)).toEqual(failure("duplicate"));
  complete("completed", "thread-2", "turn-2", "另一个项目的结论");
  const reply = await finished(grant, second.requestId, other);
  expect(reply).toMatchObject({ projectPath: other, sessionId: "thread-2", summary: "另一个项目的结论" });
  expect(await finished(grant, first.requestId)).toMatchObject({ projectPath: project, summary: REPLY_TEXT });
  context.host.revoke(project);
  expect(await exchange(grant, getBody(grant, first.requestId))).toEqual(failure("not_found"));
  expect(await exchange(grant, sendBody(grant, { resumeSessionId: "thread-1" }))).toEqual(failure("conflict"));
  expect(await exchange(grant, first)).toEqual(failure("duplicate"));
  expect(await finished(grant, second.requestId, other)).toEqual(reply);
  expect(native.turns).toBe(2);
});

it("移除运行中的项目会中断该回合，迟到的结果不能恢复回执或续接资格", async () => {
  const grant = await enable();
  const first = sendBody(grant);
  await exchange(grant, first);
  await started(1);
  context.host.revoke(project);
  await vi.waitFor(() => expect(methods("turn/interrupt")).toHaveLength(1));
  expect(await exchange(grant, getBody(grant, first.requestId))).toEqual(failure("not_found"));
  expect(await exchange(grant, sendBody(grant, { resumeSessionId: "thread-1" }))).toEqual(failure("conflict"));
  expect(await exchange(grant, first)).toEqual(failure("duplicate"));
  expect(await exchange(grant, sendBody(grant))).toMatchObject({ state: "running" });
  await started(2);
});

it("路径被替换为指向另一项目的链接时，旧回执和续接资格失效", async () => {
  const grant = await enable();
  const first = sendBody(grant);
  await exchange(grant, first);
  await started(1);
  complete();
  await finished(grant, first.requestId);
  renameSync(project, join(root, "original"));
  symlinkSync(root, project);
  expect(await exchange(grant, getBody(grant, first.requestId))).toEqual(failure("not_found"));
  expect(await exchange(grant, sendBody(grant, { resumeSessionId: "thread-1" }))).toEqual(failure("conflict"));
  expect(native.turns).toBe(1);
});

it("项目目录在原生会话创建期间被替换，排查正文不会发给 Codex", async () => {
  native.hold = "thread/start";
  const grant = await enable();
  const first = sendBody(grant);
  await exchange(grant, first);
  await vi.waitFor(() => expect(native.release).toBeDefined());
  renameSync(project, join(root, "original"));
  mkdirSync(project);
  native.release!();
  await vi.waitFor(() => expect(methods("thread/read")).toHaveLength(1));
  expect(await exchange(grant, getBody(grant, first.requestId))).toEqual(failure("not_found"));
  expect(methods("turn/start")).toEqual([]);
});

it("协作占用或用户接手的会话返回 busy，不派发", async () => {
  const grant = await enable();
  const first = sendBody(grant);
  await exchange(grant, first);
  await started(1);
  complete();
  await finished(grant, first.requestId);
  context.execution.reserve("user-tab", "run", "codex:thread-1");
  const next = sendBody(grant, { resumeSessionId: "thread-1" });
  expect(await exchange(grant, next)).toEqual(failure("busy"));
  context.execution.release("user-tab", "run");
  expect(await exchange(grant, next)).toMatchObject({ state: "running" });
  await started(2);
});

it("拒绝错误令牌、版本、项目、未启用的修复及畸形帧，均不触发 Codex", async () => {
  const grant = await enable();
  const body = sendBody(grant);
  for (const patch of [{ token: randomUUID() }, { revision: "old" }, { policy: "fix_ready" }]) {
    expect(await exchange(grant, { ...body, ...patch })).toEqual(failure("unauthorized"));
  }
  for (const invalid of [
    { ...body, projectPath: join(root, "missing") }, { ...body, projectPath: project + "/" }, { ...body, projectPath: "relative" },
    { ...body, projectPath: project + "/../project" }, { ...body, projectPath: null }, { ...body, projectPath: undefined },
    { ...body, model: "global" }, { ...body, extra: 1 }, { ...body, version: 2 }, { ...body, requestId: "x" }, { ...body, text: " " }, { ...body, text: "a\0b" },
    { ...body, text: "/review" }, { ...body, text: " /compact" }, { ...body, policy: "full-access" }, { ...body, resumeSessionId: null },
    { ...getBody(grant, body.requestId), text: "a" }, { version: 1, token: grant.token, op: "status", revision: grant.revision },
    Buffer.from("{}\n{}\n"), Buffer.alloc(65537, 97),
  ]) expect(await exchange(grant, invalid)).toEqual(failure("invalid_request"));
  expect(await exchange(grant, getBody(grant, randomUUID()))).toEqual(failure("not_found"));
  expect(native.requests).toEqual([]);
});

it("帧上限为含 LF 的 65536 字节", async () => {
  const grant = await enable();
  const body = sendBody(grant, { text: "" });
  const room = 65536 - Buffer.byteLength(JSON.stringify(body)) - 1;
  expect(await exchange(grant, { ...body, text: "a".repeat(room + 1) })).toEqual(failure("invalid_request"));
  expect(await exchange(grant, { ...body, text: "a".repeat(room) })).toMatchObject({ state: "running" });
  await started(1);
});

it("拒绝应用管理的对话目录及其子目录、链接别名和普通文件", async () => {
  const grant = await enable();
  const managed = context.conversationPath;
  const child = join(managed, "child");
  const alias = join(root, "alias");
  const file = join(root, "file");
  mkdirSync(child, { recursive: true });
  symlinkSync(managed, alias);
  writeFileSync(file, "");
  for (const projectPath of [managed, child, alias, join(alias, "child"), file]) {
    expect(await exchange(grant, sendBody(grant, { projectPath }))).toEqual(failure("invalid_request"));
    expect(await exchange(grant, getBody(grant, randomUUID(), projectPath))).toEqual(failure("invalid_request"));
  }
  expect(native.requests).toEqual([]);
});

it("目录消失或主窗口关闭后不再派发", async () => {
  const grant = await enable();
  const status = { version: 1, token: grant.token, op: "status" };
  context.window.ready = false;
  expect(await exchange(grant, sendBody(grant))).toEqual(failure("unavailable"));
  context.window.ready = true;
  rmSync(project, { recursive: true });
  expect(await exchange(grant, sendBody(grant))).toEqual(failure("invalid_request"));
  expect(await exchange(grant, status)).toMatchObject({ ok: true, projectPath: null });
  expect(native.requests).toEqual([]);
});

function requestApproval(id: number) {
  native.instance!.emit("request", { id, method: "item/commandExecution/requestApproval",
    params: { threadId: "thread-1", turnId: "turn-1", itemId: "command", command: "touch file" } });
}

it("排查模式拒绝提权请求，不展示也不放行", async () => {
  const grant = await enable();
  await exchange(grant, sendBody(grant));
  await started(1);
  requestApproval(7);
  expect(native.responses).toEqual([{ id: 7, result: { decision: "decline" } }]);
  expect(context.permissions).toEqual([]);
});

it("修复模式等待用户原生审批并打开会话，未审批时保持 running", async () => {
  const grant = await enable(true);
  const body = sendBody(grant, { policy: "fix_ready" });
  await exchange(grant, body);
  await started(1);
  expect(methods("turn/start")[0]!.params).toMatchObject({ model: "coding", approvalPolicy: "untrusted", sandboxPolicy: { type: "workspaceWrite" } });
  requestApproval(8);
  requestApproval(9);
  expect(native.responses).toEqual([]);
  expect(context.permissions).toHaveLength(2);
  expect(context.opened).toEqual([{ agent: "codex", sessionId: "thread-1", projectPath: project }]);
  expect(await exchange(grant, getBody(grant, body.requestId))).toMatchObject({ state: "running" });
  context.agents.respondPermission(context.permissions[0]!.interactionId, { decision: "allow" });
  expect(native.responses).toEqual([{ id: 8, result: { decision: "accept" } }]);
});

it("用户在 HCode 停止后报告 cancelled，不带部分结论，该会话不可续接", async () => {
  const grant = await enable();
  const body = sendBody(grant);
  await exchange(grant, body);
  await started(1);
  const key = [...(context.agents.get("codex") as unknown as { sessions: Map<string, unknown> }).sessions.keys()][0]!;
  await context.agents.bySessionKey(key)!.interrupt(key);
  expect(await finished(grant, body.requestId)).toMatchObject({ state: "cancelled", sessionId: "thread-1", summary: null });
  expect(await exchange(grant, sendBody(grant, { resumeSessionId: "thread-1" }))).toEqual(failure("conflict"));
});

it("原生失败为 failed，启动前失败为 failed，连接中断或结果不明为 unknown", async () => {
  const grant = await enable();
  const send = async () => {
    const body = sendBody(grant);
    await exchange(grant, body);
    return body.requestId;
  };
  const rejected = await send();
  await started(1);
  complete("failed");
  expect(await finished(grant, rejected)).toMatchObject({ state: "failed", summary: null });
  native.fail = "thread/start";
  expect(await finished(grant, await send())).toMatchObject({ state: "failed", sessionId: null });
  native.fail = "turn/start";
  expect(await finished(grant, await send())).toMatchObject({ state: "unknown", sessionId: "thread-2" });
  native.fail = "";
  const lost = await send();
  await started(2);
  native.instance!.emit("exit", "模拟退出");
  expect(await finished(grant, lost)).toMatchObject({ state: "unknown", sessionId: "thread-3", summary: null });
});

it("撤销会中断运行中的回合", async () => {
  const grant = await enable();
  await exchange(grant, sendBody(grant));
  await started(1);
  context.host.revoke();
  await vi.waitFor(() => expect(methods("turn/interrupt")[0]?.params).toEqual({ threadId: "thread-1", turnId: "turn-1" }));
});

it("建会话期间撤销，内容不会发给模型", async () => {
  native.hold = "thread/start";
  const grant = await enable();
  await exchange(grant, sendBody(grant));
  await vi.waitFor(() => expect(native.release).toBeDefined());
  context.host.revoke();
  native.release!();
  await vi.waitFor(() => expect(methods("thread/read")).toHaveLength(1));
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(methods("turn/start")).toEqual([]);
});

it("回合 ID 返回前撤销，取得 ID 后仍会补发中断", async () => {
  native.hold = "turn/start";
  const grant = await enable();
  await exchange(grant, sendBody(grant));
  await vi.waitFor(() => expect(native.release).toBeDefined());
  context.host.revoke();
  native.release!();
  await vi.waitFor(() => expect(methods("turn/interrupt")).toHaveLength(1), { timeout: 2000 });
});

it("启用过程中撤销不遗留授权", async () => {
  const pending = enable();
  context.host.revoke();
  await expect(pending).rejects.toThrow();
  expect(context.host.status()).toBeNull();
});

// 仅替换原生 Provider。沿用真实的注册表、执行锁、任务目录、权限决策及回执。
function installProvider(source: "claude" | "agy", version = "1.4.3") {
  const provider = context.agents.get(source);
  const calls: import("../agents/types.js").AgentSendParams[] = [];
  const sessionId = randomUUID();
  const model = source === "agy" ? "gemini-test" : "sonnet";
  const reply = { sessionId, source, acknowledged: true };
  provider.getStatus = async () => ({ found: true, kind: source, path: "/mock", version });
  provider.listModels = async () => [{ value: model, label: "可选模型", efforts: ["low", "high"] }, { value: "foreign", label: "其他" }];
  provider.send = async params => {
    calls.push(params);
    if (reply.acknowledged) await params.onNativeSession!(sessionId);
    context.execution.acceptOutcome({ agent: reply.source, sessionKey: params.sessionKey,
      executionTurnId: params.executionTurnId!, nativeSessionId: reply.sessionId, outcome: "succeeded", text: "已排查" });
    return { sessionKey: params.sessionKey };
  };
  return { calls, reply, model, sessionId };
}

it.each(["claude", "agy"] as const)("%s 复用只读研究工具、按原项目、模型和推理强度续接，接受没有原生回合号的可信结果", async source => {
  const { model, calls, sessionId } = installProvider(source);
  const grant = await context.host.enable({ source, model, allowFix: false, effort: "low" });
  expect(context.host.status()).toMatchObject({ source, model, effort: "low" });
  for (const resumeSessionId of [undefined, sessionId]) {
    const request = sendBody(grant, { resumeSessionId });
    expect(await exchange(grant, request)).toMatchObject({ state: "running" });
    expect(await finished(grant, request.requestId)).toMatchObject({ state: "succeeded", sessionId, summary: "已排查" });
    expect(calls.at(-1)).toMatchObject({ agent: source, model, effort: "low", projectPath: project,
      permissionMode: "default", research: { root: project } });
    expect(calls.at(-1)?.resumeSessionId).toBe(resumeSessionId);
    expect(calls.at(-1)?.hosted).toBeUndefined();
  }
  expect(native.requests).toHaveLength(0);
});

it.each(["claude", "agy"] as const)("%s 修复按原生默认权限派发，审批指向同一工具、目录和会话", async source => {
  const { model, sessionId } = installProvider(source);
  const provider = context.agents.get(source);
  provider.send = async params => {
    expect(params.research).toBeUndefined();
    expect(params.permissionMode).toBe("default");
    await params.onNativeSession!(sessionId);
    context.runner.handlePermission({ sessionKey: params.sessionKey, interactionId: "permission", toolUseId: "edit",
      toolName: "Edit", input: {}, canAllowForSession: false });
    context.execution.acceptOutcome({ agent: source, sessionKey: params.sessionKey, executionTurnId: params.executionTurnId!,
      nativeSessionId: sessionId, outcome: "succeeded", text: "修复已完成" });
    return { sessionKey: params.sessionKey };
  };
  const grant = await context.host.enable({ source, model, allowFix: true });
  const request = sendBody(grant, { policy: "fix_ready" });
  expect(await exchange(grant, request)).toMatchObject({ state: "running" });
  expect(await finished(grant, request.requestId)).toMatchObject({ state: "succeeded", sessionId });
  expect(context.opened).toEqual([{ agent: source, sessionId, projectPath: project }]);
});

it("未验证只读的 agy 不接受只读请求，显式开启修复也不能把只读请求升级为写入", async () => {
  const { model, calls } = installProvider("agy", "1.6.6");
  const config = { source: "agy", model, allowFix: false };
  await expect(context.host.enable(config)).rejects.toThrow("只读");
  await expect(context.host.enable({ ...config, model: "foreign", allowFix: true })).rejects.toThrow("模型");
  const grant = await context.host.enable({ ...config, allowFix: true });
  expect(await exchange(grant, { version: 1, op: "status", token: grant.token })).toMatchObject({ allowDiagnose: false, allowFix: true });
  expect(await exchange(grant, sendBody(grant))).toEqual(failure("invalid_request"));
  expect(calls).toHaveLength(0);
  const request = sendBody(grant, { policy: "fix_ready" });
  expect(await exchange(grant, request)).toMatchObject({ state: "running" });
  expect(await finished(grant, request.requestId)).toMatchObject({ state: "succeeded" });
});

it("回执工具或会话不匹配、没有身份回调时不得确认成功或交付正文", async () => {
  const { model, reply, sessionId } = installProvider("claude");
  const grant = await context.host.enable({ source: "claude", model, allowFix: false });
  for (const update of [{ source: "agy" }, { source: "claude", sessionId: "wrong" }, { sessionId, acknowledged: false }]) {
    Object.assign(reply, update);
    const request = sendBody(grant);
    await exchange(grant, request);
    expect(await finished(grant, request.requestId)).toMatchObject({ state: "unknown", summary: null });
  }
});

it("已启用的 agy 升级后再次核对只读能力，不能复用旧判断发送材料", async () => {
  const { model, calls } = installProvider("agy");
  const grant = await context.host.enable({ source: "agy", model, allowFix: true });
  context.agents.get("agy").getStatus = async () => ({ kind: "agy", found: true, version: "1.6.6", path: "/mock" });
  const request = sendBody(grant);
  await exchange(grant, request);
  expect(await finished(grant, request.requestId)).toMatchObject({ state: "failed", sessionId: null, summary: null });
  expect(calls).toHaveLength(0);
});

it("桌面固定编码来源，调用方和其他工具的路径更新不能改变或接管会话", async () => {
  const { model, calls } = installProvider("claude");
  const config = { source: "claude", model, allowFix: true };
  await expect(context.host.enable({ ...config, source: "unknown" })).rejects.toThrow("请选择编码模型");
  const grant = await context.host.enable(config);
  context.host.revokeCli("codex");
  context.host.revokeChannel("studio");
  expect(context.host.status()?.source).toBe("claude");
  expect(await exchange(grant, sendBody(grant, { source: "agy" }))).toEqual(failure("invalid_request"));
  expect(calls).toHaveLength(0);
  context.host.revokeCli("claude");
  expect(context.host.status()).toBeNull();
});
