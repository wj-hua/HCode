// 用临时项目和模拟渠道验证权限、审批与工具回传，绝不访问真实凭据或供应商。
import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, symlinkSync, existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashBytes } from "../../collaboration/workspaces/fileManifest.js";
import { ApiAgent } from "../api/apiAgent.js";
import { ApiHistory } from "../api/history.js";
import { ChannelStore } from "../api/channels.js";
import type { AgentEvents, AgentSendParams } from "../types.js";
import type { PermissionRequestEvent } from "../../../shared/types.js";
vi.mock("electron", () => ({ shell: { trashItem: vi.fn() } }));

const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture(mode: string, name?: string, input: Record<string, unknown> = {}, toolSteps = 1) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "api-tools-")));
  roots.push(root);
  const store = new ChannelStore(join(root, "config"), {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(text),
    decryptString: (data) => data.toString(),
  });
  store.save({
    id: "local",
    name: "模拟",
    protocol: "chat",
    apiKey: crypto.randomUUID(),
    models: ["test"],
    efforts: [],
    baseURL: "https://test.invalid/v1",
  });
  const events: AgentEvents = {
    rows: vi.fn(),
    state: vi.fn(),
    commands: vi.fn(),
    permission: vi.fn(),
    permissionResolved: vi.fn(),
    indexChanged: vi.fn(),
    quotaStale: vi.fn(),
    turnOutcome: vi.fn(),
  };
  const api = new ApiAgent(events, store, new ApiHistory(join(root, "history")));
  const bodies: { tools?: { function: { name: string } }[] }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      const call = bodies.length <= toolSteps && name;
      const delta = call
        ? { tool_calls: [{ index: 0, type: "function", id: "test-call-" + bodies.length, function: { name, arguments: JSON.stringify(input) } }] }
        : { content: "完成" };
      const frames = [
        ...(call ? [
          { delta: { reasoning_content: "PRIVATE_TEST_MARKER" }, finish_reason: null },
          { delta: { content: "准备执行" }, finish_reason: null },
        ] : []),
        { delta, finish_reason: null },
        { delta: {}, finish_reason: call ? "tool_calls" : "stop" },
      ];
      return new Response(
        frames
          .map(
            (choice) =>
              "data: " +
              JSON.stringify({
                id: "chatcmpl-1", model: "test", created: 1, choices: [{ index: 0, ...choice }],
                usage: name && choice.finish_reason ? { prompt_tokens: 10, completion_tokens: call ? 6 : 3 } : undefined,
              }) +
              "\n\n",
          )
          .join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    }),
  );
  const send = (options: Pick<AgentSendParams, "hosted" | "onNativeSession"> = {}) =>
    api.send({ agent: "api", sessionKey: "test", permissionMode: mode, projectPath: root, model: "local/test", text: "test", ...options });
  const done = () => vi.waitFor(() => expect(events.turnOutcome).toHaveBeenCalledTimes(1), { timeout: 4000 });
  const pending = async (): Promise<PermissionRequestEvent> => {
    await vi.waitFor(() => expect(events.permission).toHaveBeenCalledOnce());
    return vi.mocked(events.permission).mock.calls[0]![0];
  };
  return { root, api, events, send, done, bodies, pending };
}

it.each([
  ["chat", []],
  ["read-only", ["list_files", "read_file"]],
  ["workspace-write", ["delete_file", "list_files", "read_file", "write_file"]],
  ["full-access", ["delete_file", "list_files", "read_file", "run_command", "write_file"]],
] as const)("仅发布 %s 对应的工具", async (mode, names) => {
  const task = fixture(mode);
  await task.send();
  await task.done();
  expect(task.bodies[0]!.tools?.map((item) => item.function.name).sort() ?? []).toEqual(names);
  expect(task.events.state).toHaveBeenLastCalledWith(expect.objectContaining({ permissionMode: mode, state: "idle" }));
});
it("只读结果发送给同一模型，历史回放保留工具行", async () => {
  const task = fixture("read-only", "read_file", { path: "demo.txt" });
  writeFileSync(join(task.root, "demo.txt"), "fixture-text");
  await task.send();
  await task.done();
  expect(JSON.stringify(task.bodies[1])).toContain("fixture-text");
  const id = (await task.api.listSessions())[0]!.id;
  const replay = (await task.api.loadSession(id, task.root)).rows;
  for (const rows of [task.api.liveRows("test")!, replay]) {
    expect(rows.filter((row) => row.kind === "assistantText" || row.kind === "toolCall")).toEqual([
      expect.objectContaining({ kind: "assistantText", text: "准备执行", state: "complete" }),
      expect.objectContaining({ kind: "toolCall", status: "success" }),
      expect.objectContaining({ kind: "assistantText", text: "完成", state: "complete" }),
    ]);
  }
  expect(JSON.stringify(replay)).not.toContain("fixture-text");
  const progress = vi.mocked(task.events.rows).mock.calls.flatMap(([, ops]) =>
    ops.flatMap((op) => op.op === "upsert" && op.row.kind === "turnHeader" ? [op.row.chatProgress] : []),
  );
  expect(progress).toEqual(expect.arrayContaining([
    expect.objectContaining({ phase: "thinking" }),
    expect.objectContaining({ phase: "responding" }),
    expect.objectContaining({ phase: "preparingTool" }),
    expect.objectContaining({ phase: "waiting", step: 2, outputTokens: 6 }),
  ]));
  for (const rows of [task.api.liveRows("test")!, replay]) {
    expect(rows[0]).toMatchObject({ state: "completedSuccess", chatProgress: { step: 2, outputTokens: 9 } });
    expect(rows.find((row) => row.kind === "turnHeader")?.chatProgress?.phase).toBeUndefined();
    expect(JSON.stringify(rows)).not.toContain("PRIVATE_TEST_MARKER");
  }
});
it.each(["deny", "allow", "interrupt"] as const)("工作区写入等待单次审批 %s", async (decision) => {
  const task = fixture("workspace-write", "write_file", { path: "new.txt", content: "hello", expectedHash: null });
  await task.send({ onNativeSession: vi.fn() });
  const request = await task.pending();
  const dest = join(task.root, "new.txt");
  expect(existsSync(dest)).toBe(false);
  await expect(task.api.setPermissionMode("test", "full-access")).rejects.toThrow();
  expect(task.api.respondPermission("unknown", { decision: "allow" })).toBe(false);
  if (decision === "interrupt") await task.api.interrupt("test");
  else expect(task.api.respondPermission(request.interactionId, { decision })).toBe(true);
  await task.done();
  expect(task.api.respondPermission(request.interactionId, { decision: "allow" })).toBe(false);
  expect(task.events.permissionResolved).toHaveBeenCalledOnce();
  if (decision === "allow") expect(readFileSync(dest, "utf8")).toBe("hello");
  else expect(existsSync(dest)).toBe(false);
  if (decision === "interrupt") {
    expect(task.bodies).toHaveLength(1);
    expect(task.api.liveRows("test")![0]).toMatchObject({ state: "completedInterrupted", chatProgress: { step: 1 } });
  }
});
it("完全放行执行项目命令并回传输出", async () => {
  const task = fixture("full-access", "run_command", { command: "cat demo.txt" });
  writeFileSync(join(task.root, "demo.txt"), "test-shell-output");
  await task.send({ onNativeSession: vi.fn() });
  await task.done();
  expect(JSON.stringify(task.bodies[1])).toContain("test-shell-output");
  expect(task.events.permission).not.toHaveBeenCalled();
});
it.each([".env", "../outside", "link"])("拒绝向模型泄露 %s", async (path) => {
  const task = fixture("read-only", "read_file", { path });
  writeFileSync(join(task.root, ".env"), "private-value");
  symlinkSync(join(task.root, ".env"), join(task.root, "link"));
  await task.send();
  await task.done();
  expect(task.bodies).toHaveLength(2);
  expect(JSON.stringify(task.bodies)).not.toContain("private-value");
  expect(task.api.liveRows("test")).toContainEqual(expect.objectContaining({ status: "error" }));
});
it("只读模式拒绝模型自行请求写入", async () => {
  const task = fixture("read-only", "write_file", { path: "bad.txt", content: "bad", expectedHash: null });
  await task.send();
  await task.done();
  expect(task.events.permission).not.toHaveBeenCalled();
  expect(existsSync(join(task.root, "bad.txt"))).toBe(false);
});
it("审批期间文件已更新，旧版本不得删除", async () => {
  const task = fixture("workspace-write", "delete_file", { path: "demo.txt", expectedHash: hashBytes("old") });
  const path = join(task.root, "demo.txt");
  writeFileSync(path, "old");
  await task.send();
  const request = await task.pending();
  expect(request).toMatchObject({ defaultToNo: true, canAllowForSession: false });
  writeFileSync(path, "updated");
  task.api.respondPermission(request.interactionId, { decision: "allow" });
  await task.done();
  expect(readFileSync(path, "utf8")).toBe("updated");
  expect(task.api.liveRows("test")).toContainEqual(expect.objectContaining({ kind: "toolCall", status: "error" }));
});
it("停止完全放行的命令会终止进程且不再请求渠道", async () => {
  const task = fixture("full-access", "run_command", { command: "echo $$ > ready && exec sleep 10" });
  await task.send();
  const ready = join(task.root, "ready");
  await vi.waitFor(() => expect(existsSync(ready)).toBe(true));
  const pid = Number(readFileSync(ready, "utf8").trim());
  await task.api.interrupt("test");
  await task.done();
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/));
  expect(task.events.turnOutcome).toHaveBeenCalledWith(expect.objectContaining({ outcome: "cancelled" }));
  expect(task.bodies).toHaveLength(1);
});

it("超过 12 步和 48 次工具调用后仍能完成，下一轮只带成功对话文本", async () => {
  const task = fixture("read-only", "read_file", { path: "demo.txt" }, 49);
  writeFileSync(join(task.root, "demo.txt"), "tool-result-only");
  await task.send();
  await task.done();
  expect(task.bodies).toHaveLength(50);
  const session = (await task.api.listSessions())[0]!;
  const replay = await task.api.loadSession(session.id, task.root);
  expect(replay.rows[0]).toMatchObject({ state: "completedSuccess", chatProgress: { step: 50, outputTokens: 297 } });
  expect(replay.rows.filter(row => row.kind === "toolCall" && row.status === "success")).toHaveLength(49);
  expect(replay.usage).toMatchObject({ inputTokens: 500, contextUsedTokens: 10 });
  await task.send();
  await vi.waitFor(() => expect(task.events.turnOutcome).toHaveBeenCalledTimes(2));
  expect(JSON.stringify(task.bodies[50])).toContain("完成");
  expect(JSON.stringify(task.bodies[50])).not.toContain("tool-result-only");
});

// Node 内置 AbortSignal.timeout 不走 Vitest 的虚拟时钟，统一推进两种定时器。
function mockApiTime() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Timeout", "TimeoutError")), ms);
    return controller.signal;
  });
}

const idleMs = 5 * 60_000;

/** 模拟支持取消的 SSE 请求，可分别停在响应头之前或流中。 */
function mockResponse(waitForHeaders: boolean) {
  const request = Promise.withResolvers<AbortSignal>();
  let stream: ReadableStreamDefaultController<Uint8Array>;
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const signal = init.signal!;
    request.resolve(signal);
    if (waitForHeaders) return new Promise<Response>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }));
  const emit = async (delta: object, finish = false) => {
    const frame = { id: "test", model: "test", created: 1, choices: [{ index: 0, delta, finish_reason: finish ? "stop" : null }] };
    stream.enqueue(new TextEncoder().encode("data: " + JSON.stringify(frame) + "\n\n"));
    if (finish) stream.close();
    await vi.advanceTimersByTimeAsync(0);
  };
  return { request: request.promise, emit };
}

async function streamingTurn(waitForHeaders = false) {
  mockApiTime();
  const task = fixture("chat");
  const response = mockResponse(waitForHeaders);
  await task.send();
  return { ...task, signal: await response.request, emit: response.emit };
}

it.each([true, false])("首包或流中连续 5 分钟无响应才中止，保留超时原因（等待响应头 %s）", async (headers) => {
  const task = await streamingTurn(headers);
  if (!headers) {
    await vi.advanceTimersByTimeAsync(idleMs - 1000);
    await task.emit({ content: "已收到" });
  }
  await vi.advanceTimersByTimeAsync(idleMs - 1);
  expect(task.signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(task.signal.aborted).toBe(true);
  await task.done();
  expect(task.events.turnOutcome).toHaveBeenCalledWith(expect.objectContaining({
    outcome: "failed", error: "模型连续 5 分钟未响应，本次请求已停止", text: headers ? "" : "已收到",
  }));
  expect(fetch).toHaveBeenCalledOnce();
});

it("持续收到推理和正文可超过 10 分钟，结束后释放计时器", async () => {
  const task = await streamingTurn();
  for (const delta of [{ reasoning_content: "thinking" }, { content: "继续" }, { content: "完成" }]) {
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(task.signal.aborted).toBe(false);
    await task.emit(delta);
  }
  await task.emit({}, true);
  await task.done();
  expect(task.events.turnOutcome).toHaveBeenCalledWith(expect.objectContaining({ outcome: "succeeded", text: "继续完成" }));
  expect(vi.getTimerCount()).toBe(0);
});

it("等待用户审批不消耗模型空闲时间，批准后继续请求", async () => {
  mockApiTime();
  const task = fixture("workspace-write", "write_file", { path: "demo.txt", content: "ok", expectedHash: null });
  await task.send();
  const request = await task.pending();
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  expect(task.api.respondPermission(request.interactionId, { decision: "allow" })).toBe(true);
  await task.done();
  expect(task.bodies).toHaveLength(2);
  expect(task.events.turnOutcome).toHaveBeenCalledWith(expect.objectContaining({ outcome: "succeeded" }));
});

it("长时间审批后，下一次模型请求重新获得完整的 5 分钟", async () => {
  mockApiTime();
  const task = fixture("workspace-write", "write_file", { path: "demo.txt", content: "ok", expectedHash: null });
  await task.send();
  const approval = await task.pending();
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  const response = mockResponse(true);
  expect(task.api.respondPermission(approval.interactionId, { decision: "allow" })).toBe(true);
  const signal = await response.request;
  await vi.advanceTimersByTimeAsync(idleMs - 1);
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal.aborted).toBe(true);
  await task.done();
  expect(task.events.turnOutcome).toHaveBeenCalledWith(expect.objectContaining({ outcome: "failed", error: expect.stringContaining("5 分钟") }));
});

it("用户在空闲到期前停止时保留取消状态", async () => {
  const task = await streamingTurn();
  await vi.advanceTimersByTimeAsync(idleMs - 1);
  await task.api.interrupt("test");
  await task.done();
  expect(task.events.turnOutcome).toHaveBeenCalledWith(expect.objectContaining({ outcome: "cancelled", error: undefined }));
  expect(vi.getTimerCount()).toBe(0);
});

it("API 主会话仅发布委派工具并回传真实结果，子会话不能递归派发", async () => {
  const task = fixture("workspace-write", "hcode_list_agent_targets");
  const execute = vi.fn(async () => ["CHILD_TARGET"]);
  const hosted = { root: task.root, instructions: "DELEGATION_RULES", tools: [
    { name: "list_agent_targets", description: "查询目标", schema: {}, execute },
    { name: "memory_search", description: "不应暴露", schema: {}, execute },
  ] };
  await expect(task.send({ hosted, onNativeSession: vi.fn() })).rejects.toThrow();
  await task.send({ hosted });
  await task.done();
  expect(execute).toHaveBeenCalledOnce();
  expect(JSON.stringify(task.bodies[0])).toContain("DELEGATION_RULES");
  expect(JSON.stringify(task.bodies[0])).not.toContain("memory_search");
  expect(JSON.stringify(task.bodies[1])).toContain("CHILD_TARGET");
});
