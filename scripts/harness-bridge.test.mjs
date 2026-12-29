// 对真实桥接分发函数使用受控宿主，确保读取历史不会授权写入高权限会话。
import { it, expect, vi } from "vitest";
import { dispatch } from "../plugins/hcode-harness/session.mjs";

const target = { sessionId: "original", projectPath: process.cwd() };
function fixture(permission, running = false) {
  const invoke = vi.fn(async ({ method }) => {
    switch (method) {
      case "list":
        return { items: [{ sessionId: target.sessionId, cwd: target.projectPath }] };
      case "state":
        return { running, pendingInput: [] };
      case "projections":
        return { kind: "sequenced", values: { permissions: { currentValue: permission } } };
      case "prompt":
        return { accepted: true };
      default:
        throw Error("出现意外调用 " + method);
    }
  });
  const ctx = { connection: { browserPeer: {} }, typertGateway: { invoke }, jobs: { get: () => ({ owner: "other" }) } };
  const send = (input) => dispatch(ctx, { ...target, mode: "queue", op: "prompt", ...input }, vi.fn(), new AbortController().signal);
  return { send, invoke };
}

it("高权限需要逐次声明，未知权限和忙碌会话禁止发送", async () => {
  const { send, invoke } = fixture("danger-full-access");
  await expect(send()).rejects.toMatchObject({ code: "session/high-privilege" });
  await expect(send({ highPrivilege: true })).resolves.toEqual({ accepted: true });
  await expect(send()).rejects.toMatchObject({ code: "session/high-privilege" });
  expect(invoke.mock.calls.filter(([call]) => call.method === "prompt")).toHaveLength(1);
  await expect(fixture(undefined).send({ highPrivilege: true })).rejects.toMatchObject({ code: "session/unknown-permission" });
  await expect(fixture("workspace-write", true).send()).rejects.toMatchObject({ code: "session/busy" });
});
it("禁止跨项目投递、终止其他会话的任务和转发任意方法", async () => {
  const { send } = fixture("workspace-write");
  await expect(send({ projectPath: "/" })).rejects.toMatchObject({ code: "session/project-mismatch" });
  await expect(send({ op: "kill", jobId: "other" })).rejects.toMatchObject({ code: "job/not-owned" });
  await expect(send({ op: "unsafe" })).rejects.toMatchObject({ code: "bridge/unsupported" });
});

/** 只替换宿主网关，真实桥接必须保持渠道、模型和思考档位的身份。 */
function catalogFixture(invoke, signal = new AbortController().signal) {
  const ctx = { connection: { browserPeer: {} }, typertGateway: { invoke } };
  return dispatch(ctx, { op: "models" }, vi.fn(), signal);
}

const catalog = {
  groups: [{ id: "local", name: "本地", models: [{ id: "org/flash", name: "Flash", reasoning: { efforts: [{ id: "high" }] } }] }],
  failures: [],
};
const options = [{ value: "local/org/flash", label: "本地 · Flash", efforts: ["high"] }];

it("Harness 0.4 从 models.catalog 读取模型，不依赖活动会话", async () => {
  const invoke = vi.fn().mockResolvedValue(catalog);
  await expect(catalogFixture(invoke)).resolves.toEqual(options);
  expect(invoke).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ namespace: "models", method: "catalog", args: {} }));
});

it("仅当新模型目录端点不存在时兼容 0.2 的 session.modelCatalog", async () => {
  const invoke = vi.fn().mockRejectedValueOnce({ code: "gateway/invocation-unavailable" }).mockResolvedValueOnce(catalog);
  await expect(catalogFixture(invoke)).resolves.toEqual(options);
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(invoke).toHaveBeenLastCalledWith(expect.objectContaining({ namespace: "session", method: "modelCatalog", args: {} }));
});

it("渠道错误不触发旧接口重试，目录全部失败时不返回假空列表", async () => {
  const denied = { code: "gateway/access-denied" };
  const invoke = vi.fn().mockRejectedValue(denied);
  await expect(catalogFixture(invoke)).rejects.toBe(denied);
  expect(invoke).toHaveBeenCalledOnce();
  const failed = vi.fn().mockResolvedValue({ groups: [], failures: [{ id: "local" }] });
  await expect(catalogFixture(failed)).rejects.toMatchObject({ code: "models/unavailable" });
  expect(failed).toHaveBeenCalledOnce();
});

it("模型查询已取消时不再调用旧目录", async () => {
  const control = new AbortController();
  const unavailable = { code: "gateway/invocation-unavailable" };
  const invoke = vi.fn(async () => {
    control.abort();
    throw unavailable;
  });
  await expect(catalogFixture(invoke, control.signal)).rejects.toBe(unavailable);
  expect(invoke).toHaveBeenCalledOnce();
});

/** 模拟宿主 follow 帧，验证白名单投影和重连，禁止向 HCode 透传推理文字及工具参数片段。 */
async function observeFrames(frames, readImage) {
  const control = new AbortController();
  const { signal } = control;
  const output = [];
  const ctx = {
    connection: { browserPeer: {} },
    typertGateway: {
      invoke: async ({ method, args }) => method === "attachment" ? readImage(args.request)
        : { items: [{ sessionId: target.sessionId, cwd: target.projectPath }] },
      stream: async function* (namespaceRequest) {
        if (namespaceRequest.namespace === "job") {
          await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
          return;
        }
        yield* frames;
      },
    },
  };
  try {
    await expect(dispatch(ctx, { ...target, op: "watch" }, (item) => output.push(item), signal)).rejects.toThrow("session disconnected");
  } finally {
    control.abort();
  }
  return output;
}

it("重连恢复正在进行的正文，实时阶段只发一次，不泄露内部片段", async () => {
  const chunk = (data) => ({ type: "assistant-stream", frame: { type: "chunk", chunk: data } });
  const output = await observeFrames([
    {
      type: "snapshot", projections: { values: {} }, cursor: 3, hasMore: false,
      records: [{ event: { type: "step/start", time: 1, data: { step: 2, other: "private" } } }],
      assistantStream: { activeAttempt: { stream: [
        { type: "reasoning-chunks", texts: ["private"] },
        { type: "text-chunks", texts: ["部", "分"] },
      ] } },
    },
    chunk({ type: "text-delta", text: "正文" }),
    chunk({ type: "reasoning-delta", text: "private" }),
    chunk({ type: "reasoning-delta", text: "private" }),
    chunk({ type: "tool-call-delta", argumentsDelta: "private" }),
    chunk({ type: "usage", usage: { outputTokens: 32, extra: "private" } }),
  ]);
  expect(output[0]).toEqual({ event: { type: "step/start", time: 1, data: { step: 2 } } });
  expect(output.filter((item) => item.delta).map((item) => item.delta)).toEqual(["部分", "正文"]);
  expect(output.slice(output.findIndex((item) => item.ready) + 1)).toEqual([
    { delta: "正文" }, { phase: "thinking" }, { phase: "preparingTool" }, { outputTokens: 32 },
  ]);
  expect(JSON.stringify(output)).not.toContain("private");
});

it("历史和实时只解析用户图片引用，缺图不丢消息或泄露宿主元数据", async () => {
  const image = name => ({ type: "image", attachment: { name, mediaType: "image/png", attachmentId: "private-" + name, bytes: 8 } });
  const event = (kind, content) => ({ type: "user/message", time: 1, data: { source: { kind }, content } });
  const readImage = vi.fn(async ({ attachment }) => {
    if (attachment.name === "missing") throw Object.assign(Error("private-path"), { code: "session/attachment-invalid" });
    return { attachment, data: "iVBORw0KGgo=" };
  });
  const result = await observeFrames([
    { type: "snapshot", projections: { values: {} }, cursor: 2, hasMore: false, records: [
      { event: event("system", [image("hidden")]) },
      { event: event("user", [image("first")]) },
    ] },
    { type: "event", event: event("user", [{ type: "text", text: "测试" }, image("missing"), image("second")]) },
    { type: "event", event: { type: "assistant/message", time: 2, data: { message: { content: [image("hidden")] } } } },
  ], readImage);
  expect(readImage).toHaveBeenCalledTimes(3);
  expect(readImage).toHaveBeenCalledWith({ sessionId: target.sessionId, attachment: image("first").attachment });
  expect(result[0].event.data.content).toEqual([{ type: "image", name: "first", mediaType: "image/png", data: "iVBORw0KGgo=" }]);
  expect(result[2].event.data.content).toMatchObject([{ text: "测试" }, { type: "image", unavailable: true }, { type: "image", name: "second" }]);
  expect(JSON.stringify(result)).not.toMatch(/private|hidden/);
});

it("仅本次 HCode 消息可委派，实时只读、会话隔离与断开撤销生效", async () => {
  const { EventEmitter } = await import("node:events");
  const { delegateTurn } = await import("../plugins/hcode-harness/delegation.mjs");
  const socket = new EventEmitter();
  const control = new AbortController();
  const dispose = vi.fn();
  const register = vi.fn(() => dispose);
  const on = vi.fn(() => dispose);
  const agent = { session: { id: "one" }, ctx: { tools: { register }, on } };
  const emit = vi.fn();
  const permission = vi.fn(async () => "read-only");
  const done = delegateTurn({
    agent, socket, signal: control.signal, emit, checkPermission: permission, send: async () => ({ accepted: true }),
    input: { sessionId: "one", requestId: "source", tools: [{ name: "hcode_call_agent" }, { name: "hcode_list_agent_targets" }] },
  });
  await vi.waitFor(() => expect(emit).toHaveBeenCalledOnce());
  const event = on.mock.calls[0][1];
  const message = rpcId => event(agent.session, { type: "user/message", data: { source: { kind: "user", rpcId } } });
  const exec = { agent, signal: control.signal };
  const invoke = register.mock.calls[0][0].execute;
  message("foreign");
  await expect(invoke({ mode: "read-only" }, exec)).rejects.toThrow("当前回合");
  message("source");
  await expect(invoke({ mode: "execute" }, exec)).rejects.toThrow("只读");
  await expect(invoke({ mode: "read-only" }, { ...exec, agent: { session: { id: "other" } } })).rejects.toThrow("当前回合");
  const targets = register.mock.calls[1][0].execute({}, exec);
  await vi.waitFor(() => expect(emit).toHaveBeenCalledTimes(2));
  const { id } = emit.mock.calls[1][0].call;
  socket.emit("data", JSON.stringify({ id, text: JSON.stringify([{ canExecute: true, inheritedPermissionMode: "default" }]) }) + "\n");
  expect(JSON.parse(await targets)[0].canExecute).toBe(false);
  permission.mockResolvedValue("workspace-write");
  const pending = invoke({ mode: "execute" }, exec);
  await vi.waitFor(() => expect(emit).toHaveBeenCalledTimes(3));
  control.abort();
  await expect(pending).rejects.toThrow("关闭");
  await done;
  expect(dispose).toHaveBeenCalledTimes(3);
  expect(socket.listenerCount("data")).toBe(0);
  await expect(invoke({ mode: "execute" }, exec)).rejects.toThrow("当前回合");
});
