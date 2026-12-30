// 闭环测试。真实 Unix socket、授权、执行锁、注册表和 Codex 会话，仅 app-server 传输为替身，不启动 CLI 或模型。
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExternalSessionRequest } from "../../shared/externalLinks.js";
import type { PermissionRequestEvent } from "../../shared/types.js";

const native = vi.hoisted(() => ({
  instance: null as EventEmitter | null,
  requests: [] as { method: string; params: Record<string, unknown> }[],
  responses: [] as { id: number | string; result: unknown }[],
  threads: 0, turns: 0, cwd: "", hold: "", release: undefined as (() => void) | undefined, fail: "",
}));
vi.mock("../agents/codex/appServerClient.js", () => ({
  AppServerClient: class extends EventEmitter {
    readonly running = true;
    constructor() { super(); native.instance = this; }
    async ensureStarted() {}
    async call() { return { data: [], nextCursor: null }; }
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
import { InvestigationRunner } from "./codexRunner.js";
import { InvestigationHost } from "./host.js";

const REPLY_TEXT = "根因是空指针";
function notify(method: string, params: Record<string, unknown>) {
  native.instance!.emit("notification", method, params);
}
function complete(status = "completed", threadId = `thread-${native.threads}`, id = `turn-${native.turns}`, text = REPLY_TEXT) {
  if (text) notify("item/completed", { threadId, turnId: id, item: { id: `answer-${id}`, type: "agentMessage", phase: "final_answer", text } });
  notify("turn/completed", { threadId, turn: { id, status } });
}

function createHost(root: string, project: string) {
  const projects = [project];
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
  vi.spyOn(codex, "listSessions").mockResolvedValue([]);
  const unused = { hasSession: () => false, listSessions: async () => [], respondPermission: () => false, dispose: () => {} } as unknown as AgentProvider;
  const agents = new AgentRegistry({ claude: unused, agy: unused, codex });
  const execution = new SessionExecutionService({
    prepare: async params => params, send: params => agents.send(params),
    interrupt: async key => { await agents.bySessionKey(key)?.interrupt(key); },
    failedToSend: () => {}, finishedSending: () => {},
  });
  runner = new InvestigationRunner({
    execution, agents, projects: () => projects, windowReady: () => window.ready,
    defaultModel: () => "test-model", openSession: request => opened.push(request),
  });
  return { host: new InvestigationHost(runner, root), agents, execution, projects, opened, permissions, window };
}

let root: string;
let project: string;
let context: ReturnType<typeof createHost>;
type Grant = Awaited<ReturnType<InvestigationHost["enable"]>>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hcg-"));
  project = join(root, "project");
  mkdirSync(project);
  Object.assign(native, { requests: [], responses: [], threads: 0, turns: 0, cwd: project, hold: "", release: undefined, fail: "" });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  context = createHost(root, project);
});
afterEach(() => {
  native.release?.();
  context.host.revoke();
  context.agents.dispose();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true });
});

function exchange(grant: Grant, body: unknown) {
  const socket = createConnection(grant.socket);
  socket.write(Buffer.isBuffer(body) ? body : JSON.stringify(body) + "\n");
  let response = "";
  socket.on("data", chunk => response += chunk);
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    socket.on("error", reject);
    socket.on("end", () => {
      try {
        expect(response.endsWith("\n")).toBe(true);
        expect(response).not.toContain(grant.token);
        resolve(JSON.parse(response));
      } catch (error) { reject(error); }
    });
  });
}
const failure = (code: string) => ({ ok: false, version: 1, code });
const scope = (grant: Grant) => ({ version: 1, token: grant.token, revision: grant.revision, projectPath: grant.projectPath });
const sendBody = (grant: Grant, extra: object = {}) =>
  ({ ...scope(grant), op: "send", requestId: randomUUID(), policy: "diagnose_first", text: "排查登录失败", ...extra });
const getBody = (grant: Grant, requestId: string) => ({ ...scope(grant), op: "get", requestId });
const methods = (name: string) => native.requests.filter(item => item.method === name);
const started = (count: number) => vi.waitFor(() => expect(native.turns).toBe(count));
const enable = (allowFix = false) => context.host.enable({ projectPath: project, allowFix });

async function finished(grant: Grant, requestId: string) {
  return vi.waitFor(async () => {
    const reply = await exchange(grant, getBody(grant, requestId));
    expect(reply.state).not.toBe("running");
    return reply;
  });
}

it("默认关闭，启用后只暴露一个已登记项目，状态不含令牌，撤销立即关闭入口", async () => {
  expect(context.host.status()).toBeNull();
  await expect(context.host.enable({ projectPath: root, allowFix: false })).rejects.toThrow();
  await expect(context.host.enable({ projectPath: project })).rejects.toThrow();
  const grant = await enable();
  expect(statSync(dirname(grant.socket)).mode & 0o777).toBe(0o700);
  expect(statSync(grant.socket).mode & 0o777).toBe(0o600);
  expect(context.host.status()).not.toHaveProperty("token");
  expect(await exchange(grant, { version: 1, token: grant.token, op: "status" }))
    .toEqual({ ok: true, version: 1, revision: grant.revision, projectPath: project, allowFix: false });
  context.host.revoke("/other");
  expect(context.host.status()?.revision).toBe(grant.revision);
  context.host.revoke(project);
  expect(context.host.status()).toBeNull();
  expect(existsSync(dirname(grant.socket))).toBe(false);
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
  expect(methods("thread/start")[0]!.params).toMatchObject({ cwd: project, sandbox: "read-only", model: "test-model" });
  expect(methods("thread/start")[0]!.params).not.toHaveProperty("dynamicTools");
  expect(methods("turn/start")[0]!.params).toMatchObject({ sandboxPolicy: { type: "readOnly", networkAccess: false } });
  expect(await context.agents.allSessions()).toEqual([expect.objectContaining({ id: "thread-1", projectPath: project, title: "排查登录失败" })]);
  complete();
  expect(await finished(grant, body.requestId)).toEqual({ ...base, state: "succeeded", sessionId: "thread-1", summary: REPLY_TEXT });
  expect(await exchange(grant, body)).toEqual(failure("duplicate"));
  expect(native.turns).toBe(1);
});

it("只续接同一授权内同策略已成功的会话，新授权不继承", async () => {
  const grant = await enable(true);
  const first = sendBody(grant);
  await exchange(grant, first);
  await started(1);
  complete();
  await finished(grant, first.requestId);
  expect(await exchange(grant, sendBody(grant, { resumeSessionId: "user-private" }))).toEqual(failure("not_found"));
  expect(await exchange(grant, sendBody(grant, { resumeSessionId: "thread-1", policy: "fix_ready" }))).toEqual(failure("conflict"));
  const next = sendBody(grant, { resumeSessionId: "thread-1", text: "继续" });
  expect(await exchange(grant, next)).toMatchObject({ state: "running", sessionId: "thread-1" });
  await started(2);
  expect(methods("thread/resume")).toHaveLength(1);
  expect(methods("thread/resume")[0]!.params).toMatchObject({ threadId: "thread-1", sandbox: "read-only" });
  complete();
  expect(await finished(grant, next.requestId)).toMatchObject({ state: "succeeded", sessionId: "thread-1" });
  const renewed = await enable(true);
  expect(await exchange(renewed, getBody(renewed, next.requestId))).toEqual(failure("not_found"));
  expect(await exchange(renewed, sendBody(renewed, { resumeSessionId: "thread-1" }))).toEqual(failure("not_found"));
  expect(native.turns).toBe(2);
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
  for (const patch of [{ token: randomUUID() }, { revision: "old" }, { projectPath: root }, { projectPath: project + "/" }, { policy: "fix_ready" }]) {
    expect(await exchange(grant, { ...body, ...patch })).toEqual(failure("unauthorized"));
  }
  for (const invalid of [
    { ...body, extra: 1 }, { ...body, version: 2 }, { ...body, requestId: "x" }, { ...body, text: " " }, { ...body, text: "a\0b" },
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

it("项目移除、目录消失或主窗口关闭后不再派发", async () => {
  const grant = await enable();
  const status = { version: 1, token: grant.token, op: "status" };
  context.window.ready = false;
  expect(await exchange(grant, sendBody(grant))).toEqual(failure("unavailable"));
  context.window.ready = true;
  context.projects.length = 0;
  expect(await exchange(grant, sendBody(grant))).toEqual(failure("unavailable"));
  context.projects.push(project);
  rmSync(project, { recursive: true });
  expect(await exchange(grant, status)).toEqual(failure("unavailable"));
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
  expect(methods("turn/start")[0]!.params).toMatchObject({ approvalPolicy: "untrusted", sandboxPolicy: { type: "workspaceWrite" } });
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
  expect(await exchange(grant, sendBody(grant, { resumeSessionId: "thread-1" }))).toEqual(failure("not_found"));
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
