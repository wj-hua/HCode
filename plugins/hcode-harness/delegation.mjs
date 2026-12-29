// 在原生 Agent 上临时挂载 HCode 工具。仅当前请求可回调，连接断开或回合结束立即撤销。
import { randomUUID } from "node:crypto";

const names = new Set(["hcode_list_agent_targets", "hcode_list_agent_invocations", "hcode_call_agent", "hcode_await_agent_result"]);

/** 每个执行只接受本连接的一次对应回复。取消等待不重发，迟到的结果直接丢弃。 */
function callbacks(socket, emit) {
  const pending = new Map();
  let buffer = "";
  function read(chunk) {
    buffer += chunk;
    if (buffer.length > 32 * 1024 * 1024) return socket.destroy();
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      try {
        const { id, text } = JSON.parse(buffer.slice(0, end));
        if (typeof text !== "string" || typeof id !== "string") return socket.destroy();
        buffer = buffer.slice(end + 1);
        pending.get(id)?.(text);
      } catch {
        return socket.destroy();
      }
    }
  }
  socket.on("data", read);
  return {
    call(name, input, signal) {
      signal.throwIfAborted();
      const id = randomUUID();
      return new Promise((resolve, reject) => {
        const finish = (text) => {
          pending.delete(id);
          signal.removeEventListener("abort", cancel);
          if (text === undefined) reject(Error("HCode 委派连接已关闭"));
          else resolve(text);
        };
        const cancel = () => finish();
        pending.set(id, finish);
        signal.addEventListener("abort", cancel, { once: true });
        emit({ call: { id, name, input } });
      });
    },
    close() {
      socket.off("data", read);
      for (const finish of pending.values()) finish();
    },
  };
}

/** 原生只读会话只允许严格只读委派。复核发生在每次调用，不能借另一会话或后续桌面消息复用。 */
function register(agent, tool, active, checkPermission, channel) {
  const { name, description, parameters } = tool;
  if (!names.has(name)) throw Error("未授权的委派工具");
  return agent.ctx.tools.register({
    name, description, parameters, host: "independent",
    output: { schema: { type: "string" }, render: (_args, text) => [{ type: "text", text }] },
    async execute(args, exec) {
      if (exec.agent?.session.id !== agent.session.id || !active()) throw Error("当前回合未启用 HCode 委派");
      const permission = await checkPermission();
      if (!active()) throw Error("HCode 委派已结束");
      if (!["workspace-write", "read-only", "danger-full-access"].includes(permission)) throw Error("无法确定 Harness 委派权限");
      if (name === "hcode_call_agent" && args.mode !== "read-only" && permission === "read-only")
        throw Error("Harness 只读会话只能发起只读委派");
      const text = await channel.call(name, args, exec.signal);
      if (name !== "hcode_list_agent_targets" || permission !== "read-only") return text;
      // 只读是 Harness 会话的实时限制，HCode 对应的连接模式本身无法区分只读和工作区。
      const targets = JSON.parse(text);
      if (!Array.isArray(targets)) return text;
      return JSON.stringify(targets.map(target => ({
        ...target, canExecute: false, canExecuteParallel: false, inheritedPermissionMode: undefined,
        parallelExecution: "当前 Harness 会话只允许严格只读委派，先检查 canReadOnly。",
      })));
    },
  });
}

export async function delegateTurn({ agent, input, socket, signal, emit, checkPermission, send }) {
  const channel = callbacks(socket, emit);
  const disposers = [];
  let matched = false;
  let ended = false;
  let finish;
  const done = new Promise(resolve => { finish = () => { ended = true; resolve(); }; });
  const active = () => matched && !ended && !signal.aborted;
  signal.addEventListener("abort", finish, { once: true });
  try {
    disposers.push(agent.ctx.on("session/event", (session, event) => {
      if (session.id !== input.sessionId) return;
      if (event.type === "user/message" && event.data.source.kind === "user" && event.data.source.rpcId === input.requestId) matched = true;
      if (event.type === "turn/end" && matched) finish();
    }));
    for (const tool of input.tools) disposers.push(register(agent, tool, active, checkPermission, channel));
    const receipt = await send();
    if (receipt?.accepted !== true) throw Error("Harness 未接受请求");
    emit({ ready: receipt });
    await done;
    return true;
  } finally {
    ended = true;
    signal.removeEventListener("abort", finish);
    channel.close();
    for (const dispose of disposers.reverse()) dispose();
  }
}
