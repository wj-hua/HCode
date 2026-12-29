// API 和 Harness 只接收当前主会话的普通委派工具，不能转发宿主记忆、批量写入或任意 MCP 工具。
import { AWAIT_AGENT_RESULT, CALL_AGENT_TOOL, LIST_AGENT_INVOCATIONS_TOOL, LIST_AGENT_TARGETS_TOOL } from "../../shared/agentInvocation.js";
import type { HostedRuntime } from "../sessions/researchRuntime.js";

const allowed = new Set([CALL_AGENT_TOOL, LIST_AGENT_TARGETS_TOOL, LIST_AGENT_INVOCATIONS_TOOL, AWAIT_AGENT_RESULT]);

/** 统一渠道工具名，保留原始授权闭包和参数契约。 */
export function delegationTools(runtime?: HostedRuntime) {
  return (runtime?.tools ?? []).filter(tool => allowed.has(tool.name)).map(tool => ({ ...tool, name: "hcode_" + tool.name }));
}
