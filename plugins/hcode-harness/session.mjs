// 将 Harness 会话、任务投影成 HCode 所需的最小数据，不导出宿主请求、凭据和上下文注入。
import { isAbsolute } from "node:path";
import { realpathSync } from "node:fs";
import { delegateTurn } from "./delegation.mjs";
import { follow } from "./streams.mjs";

function fail(code) {
  throw Object.assign(Error(code), { code });
}

/** 0.4 把只读目录迁到 models。仅在新端点未注册时尝试 0.2 的接口，鉴权或渠道失败原样上报。 */
async function modelCatalog(invoke, signal) {
  try {
    return await invoke("catalog", undefined, "models");
  } catch (error) {
    if (error?.code !== "gateway/invocation-unavailable" || signal.aborted) throw error;
    return invoke("modelCatalog");
  }
}

/** 不向调用方提供任意 RPC。所有会话操作均核对原生目录与 ID。 */
export async function dispatch(ctx, input, emit, signal, socket) {
  const { op, sessionId, projectPath } = input;
  const peer = ctx.connection.browserPeer;
  const invoke = (method, request, namespace = "session") =>
    ctx.typertGateway.invoke({
      namespace,
      method,
      args: request === undefined ? {} : { request },
      peer,
      signal,
    });
  const stream = (namespace, method, request) => ctx.typertGateway.stream({ namespace, method, args: { request }, peer, signal });
  if (op === "ping") return { version: 1, pid: process.pid, delegation: true };
  if (op === "models") {
    const catalog = await modelCatalog(invoke, signal);
    if (!catalog.groups.length && catalog.failures.length) fail("models/unavailable");
    return catalog.groups.flatMap((group) =>
      group.models.map((model) => ({
        value: group.id + "/" + model.id,
        label: group.name + " · " + model.name,
        efforts: model.reasoning?.efforts.map((option) => option.id),
      })),
    );
  }
  if (!["list", "create", "watch", "history", "prompt", "delegate", "cancel", "rename", "kill"].includes(op)) fail("bridge/unsupported");
  if (op !== "list" && !isAbsolute(projectPath)) fail("session/path");
  if (op === "create") return invoke("create", { cwd: projectPath });
  const { items } = await ctx.typertGateway.invoke({ namespace: "session", method: "list", args: { _request: {} }, peer, signal });
  const sessions = items.filter((item) => item.cwd && item.origin !== "subagent");
  if (op === "list")
    return sessions.map((item) => ({
      id: item.sessionId,
      projectPath: item.cwd,
      updatedAt: item.updatedAt,
      title: item.projections?.values.title || "Harness 会话",
      running: item.running,
    }));
  const session = sessions.find((item) => item.sessionId === sessionId);
  if (!session || realpathSync(session.cwd) !== realpathSync(projectPath)) fail("session/project-mismatch");
  if (op === "watch" || op === "history") return follow({ invoke, stream, sessionId, emit, signal, watch: op === "watch" });
  if (op === "rename") return invoke("rename", { sessionId, title: input.title });
  if (op === "cancel") return invoke("cancel", { sessionId });
  if (op === "kill") {
    if (ctx.jobs.get(input.jobId, sessionId).owner !== sessionId) fail("job/not-owned");
    return invoke("kill", { sessionId, jobId: input.jobId }, "job");
  }
  return prompt(ctx, input, invoke, signal, emit, socket);
}

/** 不修改权限设置。选模只更新当前 Agent，避免原生 selectModel 同时写回全局默认。 */
async function prompt(ctx, input, invoke, signal, emit, socket) {
  const { sessionId, model, effort, highPrivilege, requestId, content, mode } = input;
  const state = await invoke("state", { sessionId });
  if (mode === "queue" && (state.running || state.queue?.length || state.pendingInput.length)) fail("session/busy");
  if (mode === "steer" && !state.running) fail("session/idle");
  const checkPermission = async () => {
    const projections = await invoke("projections", { sessionId });
    const permission = projections.values.permissions?.currentValue;
    if (!permission || projections.kind !== "sequenced") fail("session/unknown-permission");
    if (!["workspace-write", "read-only"].includes(permission) && highPrivilege !== true) fail("session/high-privilege");
    return permission;
  };
  await checkPermission();
  const delegate = input.op === "delegate";
  if (delegate && mode !== "queue") fail("bridge/unsupported");
  let agent;
  if (model || delegate) {
    const resolved = await ctx.sessionController.resolveAgent(sessionId);
    if (resolved.error) throw resolved.error;
    agent = resolved.agent;
  }
  if (model) {
    const split = model.indexOf("/");
    if (split < 1 || mode !== "queue") fail("models/invalid");
    const selected = {
      provider: model.slice(0, split),
      model: model.slice(split + 1),
      ...(effort ? { reasoningEffort: effort } : {}),
    };
    await ctx.llm.resolveCallConfig(selected);
    signal.throwIfAborted();
    agent.model.select(selected);
  }
  signal.throwIfAborted();
  const send = () => invoke("prompt", { sessionId, requestId, mode, content });
  if (delegate) return delegateTurn({ agent, input, socket, signal, emit, checkPermission, send });
  return send();
}
