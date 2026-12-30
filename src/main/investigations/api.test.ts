// 用真实的桌面授权、API 会话、审批和临时历史验证排查请求。仅加密设施和外部模型使用替身。
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InvestigationGrant } from "../../shared/investigations.js";
import type { PermissionRequestEvent } from "../../shared/types.js";
import { ApiAgent } from "../agents/api/apiAgent.js";
import { ChannelStore } from "../agents/api/channels.js";
import { ApiHistory } from "../agents/api/history.js";
import { AgentRegistry } from "../agents/registry.js";
import type { AgentProvider } from "../agents/types.js";
import { SessionExecutionService } from "../sessions/sessionExecutionService.js";
import { InvestigationRunner } from "./sessionRunner.js";
import { InvestigationHost } from "./host.js";
import { exchange } from "./testSocket.js";

vi.mock("electron", () => ({ shell: { trashItem: vi.fn() } }));
const config = { source: "api", model: "studio/team/large", allowFix: false };
let root: string;
let projectPath: string;
let context: ReturnType<typeof setup>;
interface Body { model: string; reasoning_effort?: string; messages: { content: string }[]; tools: { function: { name: string } }[] }

/** 模拟流式供应商。需要写入时先请求创建文件，收到工具回执后才给最终答复。 */
function channelReply(write: boolean) {
  const args = JSON.stringify({ path: "new.txt", content: "hello", expectedHash: null });
  const call = { index: 0, type: "function", id: "test-write", function: { name: "write_file", arguments: args } };
  const delta = write ? { tool_calls: [call] } : { content: "已检查" };
  const frames = [{ delta, finish_reason: null }, { delta: {}, finish_reason: write ? "tool_calls" : "stop" }];
  const body = frames.map(choice => "data: " + JSON.stringify({
    id: "chatcmpl-1", model: "team/large", created: 1, choices: [{ index: 0, ...choice }],
  }) + "\n\n").join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function setup() {
  const store = new ChannelStore(join(root, "channels"), {
    isEncryptionAvailable: () => true, encryptString: text => Buffer.from(text), decryptString: data => data.toString(),
  });
  store.save({ id: "studio", name: "模拟", protocol: "chat", apiKey: randomUUID(), models: ["team/large"], efforts: ["low"],
    options: [{ id: "team/large", efforts: ["high"] }],
    baseURL: "https://test.invalid/v1" });
  const bodies: Body[] = [];
  const fetch = vi.fn(async (_url: string, request: RequestInit) => {
    const body: Body = JSON.parse(String(request.body));
    bodies.push(body);
    return channelReply(body.messages.at(-1)?.content === "创建文件");
  });
  vi.stubGlobal("fetch", fetch);
  const openSession = vi.fn();
  const permissions: PermissionRequestEvent[] = [];
  let runner: InvestigationRunner;
  const api = new ApiAgent({
    rows: vi.fn(), commands: vi.fn(), permissionResolved: vi.fn(), indexChanged: vi.fn(), quotaStale: vi.fn(),
    state: event => {
      agents.observeState(event);
      if (event.sessionId) execution.observeIdentity(event.sessionKey, event.agent, event.sessionId);
    },
    turnOutcome: event => execution.acceptOutcome(event),
    permission: event => { if (!runner.handlePermission(event)) permissions.push(event); },
  }, store, new ApiHistory(join(root, "history")));
  const unused = { hasSession: () => false, respondPermission: () => false, dispose: vi.fn() } as unknown as AgentProvider;
  const agents = new AgentRegistry({ api, codex: unused, claude: unused, agy: unused });
  const execution = new SessionExecutionService({
    prepare: async params => params, send: params => agents.send(params), interrupt: key => api.interrupt(key),
    failedToSend: vi.fn(), finishedSending: vi.fn(),
  });
  runner = new InvestigationRunner({ agents, execution, conversationPath: join(root, "chat"), windowReady: () => true, openSession });
  return { api, agents, permissions, openSession, fetch, bodies, host: new InvestigationHost(runner, root) };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "gapi-"));
  projectPath = join(root, "project");
  mkdirSync(projectPath);
  context = setup();
});

afterEach(() => {
  context.host.revoke();
  context.agents.dispose();
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

async function send(grant: InvestigationGrant, options: object = {}) {
  const request = { version: 1, token: grant.token, revision: grant.revision, projectPath, requestId: randomUUID() };
  expect(await exchange(grant, { ...request, op: "send", text: "排查错误", policy: "diagnose_first", ...options }))
    .toMatchObject({ state: "running" });
  return () => vi.waitFor(async () => {
    const result = await exchange(grant, { ...request, op: "get" });
    expect(result.state).not.toBe("running");
    return result;
  });
}

it("使用指定渠道的只读工具，按模型独立档位续接，外部请求不能重选模型或获取密钥", async () => {
  await expect(context.host.enable({ ...config, effort: "low" })).rejects.toThrow("推理强度");
  const grant = await context.host.enable({ ...config, effort: "high" });
  expect(await exchange(grant, { version: 1, token: grant.token, op: "status" })).toEqual({
    ok: true, version: 1, revision: grant.revision, projectPath: null, allowFix: false,
  });
  const forged = { version: 1, op: "send", token: grant.token, revision: grant.revision, projectPath,
    requestId: randomUUID(), policy: "diagnose_first", text: "排查错误", model: "other/large" };
  expect(await exchange(grant, forged)).toMatchObject({ ok: false, code: "invalid_request" });
  const done = await send(grant);
  const first = await done();
  expect(first).toMatchObject({ state: "succeeded", summary: "已检查", sessionId: expect.any(String) });
  const next = await send(grant, { resumeSessionId: first.sessionId, text: "继续" });
  expect(await next()).toMatchObject({ state: "succeeded", sessionId: first.sessionId });
  expect(context.bodies.map(body => body.model)).toEqual(["team/large", "team/large"]);
  expect(context.bodies.map(body => body.reasoning_effort)).toEqual(["high", "high"]);
  expect(context.bodies[1]!.messages.map(item => item.content)).toEqual(["排查错误", "已检查", "继续"]);
  expect(context.bodies[0]!.tools.map(tool => tool.function.name).sort()).toEqual(["list_files", "read_file"]);
  expect(await context.api.listSessions()).toHaveLength(1);
});

it("修复只在 HCode 确认后落盘，不提供命令执行", async () => {
  const grant = await context.host.enable({ ...config, allowFix: true });
  const done = await send(grant, { text: "创建文件", policy: "fix_ready" });
  await vi.waitFor(() => expect(context.permissions).toHaveLength(1));
  expect(context.openSession).toHaveBeenCalledWith({ agent: "api", projectPath, sessionId: expect.any(String) });
  expect(context.bodies[0]!.tools.map(tool => tool.function.name).sort()).toEqual(["delete_file", "list_files", "read_file", "write_file"]);
  expect(context.bodies[0]).not.toHaveProperty("reasoning_effort");
  const file = join(projectPath, "new.txt");
  expect(existsSync(file)).toBe(false);
  context.agents.respondPermission(context.permissions[0]!.interactionId, { decision: "allow" });
  expect(await done()).toMatchObject({ state: "succeeded" });
  expect(readFileSync(file, "utf8")).toBe("hello");
});

it("模型已下线时拒绝启用，保存所选渠道后作废授权和正在启动的监听器", async () => {
  const { host } = context;
  await expect(host.enable({ ...config, model: "studio/other" })).rejects.toThrow("模型不可用");
  const first = await host.enable(config);
  host.revokeChannel("stu");
  expect(host.status()?.revision).toBe(first.revision);
  host.revokeChannel("studio");
  expect(host.status()).toBeNull();
  const pending = host.enable(config);
  host.revokeChannel("studio");
  await expect(pending).rejects.toThrow("授权已变更");
  expect(host.status()).toBeNull();
  expect(context.fetch).not.toHaveBeenCalled();
});

it("更新使用中的渠道会中断待审批的修复，旧审批不能写文件", async () => {
  const grant = await context.host.enable({ ...config, allowFix: true });
  await send(grant, { text: "创建文件", policy: "fix_ready" });
  await vi.waitFor(() => expect(context.permissions).toHaveLength(1));
  const approval = context.permissions[0]!;
  context.host.revokeChannel("studio");
  expect(context.host.status()).toBeNull();
  await vi.waitFor(() => expect(context.api.liveRows(approval.sessionKey)?.[0]).toMatchObject({ state: "completedInterrupted" }));
  expect(context.api.respondPermission(approval.interactionId, { decision: "allow" })).toBe(false);
  expect(existsSync(join(projectPath, "new.txt"))).toBe(false);
  expect(context.fetch).toHaveBeenCalledTimes(1);
});
