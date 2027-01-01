// 协议和会话边界测试。所有请求均被本地替身截获，不访问模型服务或系统钥匙串。
import { afterEach, it, vi, expect } from "vitest";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { complete, discover } from "../api/client.js";
import { ChannelStore } from "../api/channels.js";
import { ApiAgent } from "../api/apiAgent.js";
import { ApiHistory } from "../api/history.js";
import type { AgentEvents } from "../types.js";
import { checkRemoteInvoke } from "../../remoteControl/policy.js";
import { invocationPermission } from "../../invocations/invocationContracts.js";
vi.mock("electron", () => ({ shell: { trashItem: vi.fn() } }));
const channel = {
  id: "local",
  name: "模拟",
  baseURL: "https://test.invalid/v1",
  models: ["test"],
  efforts: ["high"],
  apiKey: crypto.randomUUID(),
  protocol: "chat" as const,
};
const chat = [
  {
    id: "chatcmpl-1",
    created: 1,
    model: "test",
    choices: [{ index: 0, delta: { role: "assistant", content: "hello" }, finish_reason: null }],
  },
  {
    id: "chatcmpl-1",
    created: 1,
    model: "test",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
  },
];
const anthropic = [
  {
    type: "message_start",
    message: {
      id: "msg_1",
      model: "test",
      role: "assistant",
      type: "message",
      content: [],
      usage: { input_tokens: 7, output_tokens: 0 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
  { type: "message_stop" },
];
const responses = [
  { type: "response.created", response: { id: "resp_1", model: "test", created_at: 1 } },
  { type: "response.output_item.added", output_index: 0, item: { id: "msg_1", type: "message", role: "assistant", content: [] } },
  { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "hello" },
  {
    type: "response.output_item.done",
    output_index: 0,
    item: { id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text: "hello", annotations: [] }] },
  },
  {
    type: "response.completed",
    response: { id: "resp_1", status: "completed", usage: { input_tokens: 7, output_tokens: 2, total_tokens: 9 } },
  },
];
const gemini = [
  {
    candidates: [{ content: { role: "model", parts: [{ text: "hello" }] }, finishReason: "STOP", index: 0 }],
    usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2, totalTokenCount: 9 },
  },
];
function response(frames: unknown[]) {
  return new Response(frames.map((frame) => "data: " + JSON.stringify(frame) + "\n\n").join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}
afterEach(() => vi.unstubAllGlobals());
it.each([
  ["chat", "/chat/completions", chat],
  ["anthropic", "/messages", anthropic],
  ["responses", "/responses", responses],
  ["gemini", "/models/test:streamGenerateContent", gemini],
] as const)("%s 探测模型、收流和用量", async (protocol, suffix, frames) => {
  const route = { ...channel, protocol };
  const service = vi.fn(async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe("error");
    if (url.endsWith("/models"))
      return Response.json(protocol === "gemini" ? { models: [{ name: "models/test" }] } : { data: [{ id: "test" }] });
    expect(url).toContain(suffix);
    expect(String(init.body).toLowerCase()).toContain("high");
    return response([...frames]);
  });
  vi.stubGlobal("fetch", service);
  expect(await discover(route)).toEqual(["test"]);
  const onProgress = vi.fn();
  let answer = "";
  const usage = await complete({
    channel: route,
    model: "test",
    effort: "high",
    messages: [{ role: "user", content: "ask" }],
    onProgress,
    onText: (text) => {
      answer += text;
    },
    signal: new AbortController().signal,
  });
  expect(answer).toBe("hello");
  expect(onProgress).toHaveBeenCalledWith({ phase: "waiting", step: 1 });
  expect(onProgress).not.toHaveBeenCalledWith(expect.objectContaining({ phase: "thinking" }));
  expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ outputTokens: 2 }));
  expect(usage.outputTokens).toBe(2);
  expect(service).toHaveBeenCalledTimes(2);
});
// 经过真实 SDK 协议适配器，确认只取事件类型，推理内容不混入正文或进度。
it.each([
  ["chat", [
    { ...chat[0], choices: [{ index: 0, delta: { reasoning_content: "PRIVATE_TEST_MARKER" } }] },
    ...chat,
  ]],
  ["anthropic", [
    anthropic[0],
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "PRIVATE_TEST_MARKER" } },
    { type: "content_block_stop", index: 0 },
    ...anthropic.slice(1).map((frame) => frame.index === 0 ? { ...frame, index: 1 } : frame),
  ]],
  ["responses", [
    responses[0],
    { type: "response.output_item.added", output_index: 0, item: { id: "rs_1", type: "reasoning" } },
    { type: "response.reasoning_summary_text.delta", item_id: "rs_1", summary_index: 0, delta: "PRIVATE_TEST_MARKER" },
    { type: "response.output_item.done", output_index: 0, item: { id: "rs_1", type: "reasoning" } },
    ...responses.slice(1).map((frame) => frame.output_index === 0 ? { ...frame, output_index: 1 } : frame),
  ]],
  ["gemini", [
    { candidates: [{ content: { role: "model", parts: [{ text: "PRIVATE_TEST_MARKER", thought: true }] }, index: 0 }] },
    ...gemini,
  ]],
] as const)("%s 只同步思考状态，收到首字前已进入等待", async (protocol, frames) => {
  const onProgress = vi.fn();
  const onText = vi.fn();
  vi.stubGlobal("fetch", async () => {
    expect(onProgress).toHaveBeenCalledWith({ step: 1, phase: "waiting" });
    return response([...frames]);
  });
  await complete({
    channel: { ...channel, protocol }, model: "test", messages: [{ role: "user", content: "ask" }],
    signal: new AbortController().signal, onProgress, onText,
  });
  expect(onProgress).toHaveBeenCalledWith({ phase: "thinking" });
  expect(onText.mock.calls.flat().join("")).toBe("hello");
  expect(JSON.stringify(onProgress.mock.calls)).not.toContain("PRIVATE_TEST_MARKER");
});

it("Chat 流中的用量快照可以增长，同一步重复上报只计一次", async () => {
  const onProgress = vi.fn();
  const snapshot = (completion_tokens: number) => ({
    id: "chatcmpl-1", model: "test", created: 1, choices: [], usage: { prompt_tokens: 7, completion_tokens },
  });
  vi.stubGlobal("fetch", async () => response([chat[0], snapshot(1), snapshot(1), chat[1]]));
  const usage = await complete({
    channel, model: "test", messages: [{ role: "user", content: "ask" }],
    signal: new AbortController().signal, onProgress, onText: vi.fn(),
  });
  expect(onProgress.mock.calls.map(([change]) => change.outputTokens)).toEqual([undefined, 1, 2]);
  expect(usage.outputTokens).toBe(2);
});

it.each([
  ["chat", [chat[0], { ...chat[1], usage: { prompt_tokens: 7 } }]],
  ["gemini", [{ ...gemini[0], usageMetadata: { promptTokenCount: 7 } }]],
] as const)("%s 未上报输出用量就不展示计数", async (protocol, frames) => {
  const onProgress = vi.fn();
  vi.stubGlobal("fetch", async () => response([...frames]));
  const usage = await complete({
    channel: { ...channel, protocol }, model: "test", messages: [{ role: "user", content: "ask" }],
    signal: new AbortController().signal, onProgress, onText: vi.fn(),
  });
  expect(usage.outputTokens).toBeUndefined();
  expect(onProgress).not.toHaveBeenCalledWith(expect.objectContaining({ outputTokens: expect.any(Number) }));
});

it("内网 HTTP 先确认再获取和保存，重开后沿用已保存地址，列表不包含确认字段和密钥", async () => {
  const root = mkdtempSync(join(tmpdir(), "api-http-"));
  const open = () => new ChannelStore(join(root, "store"), {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(text).reverse(),
    decryptString: (buffer) => buffer.reverse().toString(),
  });
  const store = open();
  const baseURL = "http://gateway.invalid:18082/v1";
  const draft = { ...channel, baseURL };
  const service = vi.fn(async () => Response.json({ data: [{ id: "test" }] }));
  vi.stubGlobal("fetch", service);
  try {
    expect(() => store.prepare(draft, true)).toThrow("确认 HTTP");
    expect(() => store.save(draft)).toThrow("确认 HTTP");
    expect(store.list()).toEqual([]);
    const approved = { ...draft, confirmedHttpURL: baseURL };
    await expect(discover(store.prepare({ ...approved, models: [] }, true))).resolves.toEqual(["test"]);
    expect(service).toHaveBeenCalledWith(baseURL + "/models", expect.objectContaining({ redirect: "error" }));
    expect(store.list()).toEqual([]);
    const [saved] = store.save(approved);
    expect(saved).not.toHaveProperty("apiKey");
    expect(saved).not.toHaveProperty("confirmedHttpURL");
    expect(open().prepare(saved!, true).apiKey).toBe(channel.apiKey);
    expect(open().resolve("local/test").channel.baseURL).toBe(baseURL);
    expect(() => store.save({ ...approved, baseURL: baseURL + "/other", confirmedHttpURL: baseURL + "/other" })).toThrow("已有渠道");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([[401, "API Key"], [403, "权限"], [404, "基础 URL"]] as const)("获取模型时 HTTP %i 提示具体检查项", async (status, hint) => {
  vi.stubGlobal("fetch", async () => new Response(null, { status }));
  await expect(discover(channel)).rejects.toThrow(hint);
});

it("桌面凭据不随渠道或远程接口回传，重开沿用原 ID 且不跨渠道重放", async () => {
  const root = mkdtempSync(join(tmpdir(), "api-history-"));
  const dir = join(root, "sessions");
  const file = join(root, "store");
  const store = new ChannelStore(file, {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(text).reverse(),
    decryptString: (buffer) => buffer.reverse().toString(),
  });
  const events: AgentEvents = {
    rows: vi.fn(),
    indexChanged: vi.fn(),
    turnOutcome: vi.fn(),
    state: vi.fn(),
    commands: vi.fn(),
    permission: vi.fn(),
    permissionResolved: vi.fn(),
    quotaStale: vi.fn(),
  };
  const api = new ApiAgent(events, store, new ApiHistory(dir));
  const service = vi.fn(async (_url: string, _init: RequestInit) => response(chat));
  vi.stubGlobal("fetch", service);
  try {
    expect(JSON.stringify(store.save(channel))).not.toContain(channel.apiKey);
    expect(readFileSync(file).toString()).not.toContain(channel.apiKey);
    store.save({ ...channel, id: "other" });
    for (const name of ["channels:save", "channels:list", "channels:discover"])
      expect(checkRemoteInvoke({} as never, name, [])).toBe(false);
    const params = {
      agent: "api" as const,
      projectPath: root,
      permissionMode: "chat",
      sessionKey: "key",
      model: "local/test",
      text: "ask",
    };
    await api.send(params);
    await vi.waitFor(() => expect(events.turnOutcome).toHaveBeenCalledWith(expect.objectContaining({ outcome: "succeeded" })));
    api.closeSession("key");
    const id = (await api.listSessions())[0]!.id;
    await expect(api.loadSession(id, dir)).rejects.toThrow("项目不匹配");
    await expect(api.send({ ...params, resumeSessionId: id, model: "other/test" })).rejects.toThrow("切换渠道");
    await api.send({ ...params, resumeSessionId: id, text: "next" });
    await vi.waitFor(() => expect(events.turnOutcome).toHaveBeenCalledTimes(2));
    expect(String(service.mock.calls[1]![1].body)).toContain("hello");
    expect((await api.loadSession(id, root)).rows).toHaveLength(6);
    service.mockImplementation(async () => new Response(channel.apiKey, { status: 401 }));
    await api.send({ ...params, text: "error" });
    await vi.waitFor(() => expect(events.turnOutcome).toHaveBeenCalledWith(expect.objectContaining({ outcome: "failed" })));
    expect(JSON.stringify(vi.mocked(events.state).mock.calls)).not.toContain(channel.apiKey);
    expect(service).toHaveBeenCalledTimes(3);
    const last = api.liveRows("key")?.findLast((row) => row.kind === "turnHeader");
    expect(last?.state).toBe("failed");
    expect(last?.chatProgress?.phase).toBeUndefined();
  } finally {
    api.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
it("新增委派后端不冒充严格只读或文件限定能力", () => {
  const source = { agent: "codex" as const, permissionMode: "on-request", projectPath: "/tmp", text: "", sessionKey: "test" };
  const input = { agent: "dsh" as const, mode: "execute" as const, prompt: "test" };
  expect(() => invocationPermission(source, input)).toThrow("完全放行");
  expect(invocationPermission({ ...source, permissionMode: "full-access" }, input)).toBe("harness");
  expect(invocationPermission(source, { ...input, agent: "api" })).toBe("chat");
  expect(() => invocationPermission(source, { ...input, agent: "api", mode: "read-only" })).toThrow("受限");
  expect(() => invocationPermission(source, { ...input, agent: "api" }, true)).toThrow("受限");
});

it("同一提供商按模型单独声明名称、思考强度和容量，旧配置沿用提供商参数", async () => {
  const root = mkdtempSync(join(tmpdir(), "api-models-"));
  const store = new ChannelStore(join(root, "catalog"), {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(text),
    decryptString: (buffer) => buffer.toString(),
  });
  try {
    const options = [{ id: "test", name: "轻量", efforts: ["low"], contextWindow: 64000, maxOutputTokens: 4000 }];
    store.save({ ...channel, models: ["test", "org/pro"], options });
    const api = new ApiAgent({} as AgentEvents, store, new ApiHistory(root));
    expect(await api.listModels()).toMatchObject([
      { label: "模拟 · 轻量", value: "local/test", providerName: "模拟", modelName: "轻量", efforts: ["low"] },
      { label: "模拟 · org/pro", value: "local/org/pro", efforts: ["high"] },
    ]);
    expect(() => store.save({ ...channel, options: [{ id: "missing" }] })).toThrow();
    expect(() => store.save({ ...channel, options: [...options, ...options] })).toThrow();
    const service = vi.fn(async (_url: string, _init: RequestInit) => response(chat));
    vi.stubGlobal("fetch", service);
    const usage = await complete({
      ...store.resolve("local/test"),
      messages: [{ role: "user", content: "test" }],
      signal: new AbortController().signal,
      onText: vi.fn(),
      onProgress: vi.fn(),
    });
    expect(usage.contextWindowTokens).toBe(64000);
    expect(JSON.parse(String(service.mock.calls[0]![1].body)).max_tokens).toBe(4000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
