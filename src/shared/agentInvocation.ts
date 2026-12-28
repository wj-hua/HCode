// 普通会话工具调用的记录；提示词来自主 AI，原生终态与展示状态分开。
import type { ChatSendParams, ChatUsage } from './types.js';
import type { ScopedWriteFeedback } from './codeDelivery.js';
export const INVOCATION_LIMITS = { maxPromptLength: 24_000, maxCallsPerTurn: 8, maxParallelTasks: 2, maxWritePaths: 40 } as const;
export const CALL_AGENT_TOOL = 'call_agent';
export const CALL_AGENTS_TOOL = 'call_agents';
export const AWAIT_AGENT_RESULT = 'await_agent_result';
export const LIST_AGENT_TARGETS_TOOL = 'list_agent_targets';
export const LIST_AGENT_INVOCATIONS_TOOL = 'list_agent_invocations';
export const INVOCATION_AGENTS = ['claude', 'codex', 'agy', 'dsh', 'api'] as const;
export type InvocationAgent = typeof INVOCATION_AGENTS[number];
export interface AgentInvocationInput {
  agent: InvocationAgent;
  prompt: string;
  mode: 'read-only' | 'execute';
  model?: string;
  continueInvocationId?: string;
}
export interface ParallelInvocationTask {
  taskKey: string;
  agent: InvocationAgent;
  prompt: string;
  model?: string;
  allowedPaths: string[];
}
export interface InvocationWriteScope {
  batchId: string;
  /** 旧记录无批次总数，回读时不能仅凭现存条目推断整批成功。 */
  taskCount?: number;
  taskKey: string;
  allowedPaths: string[];
}
export interface AgentInvocation {
  id: string;
  seq: number;
  createdAt: number;
  source: Omit<ChatSendParams, 'text' | 'images' | 'files'>;
  sourceTurnId: string;
  input: AgentInvocationInput;
  sessionKey: string;
  nativeSessionId?: string;
  status: 'running' | 'stopping' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
  output?: string;
  error?: string;
  usage?: ChatUsage;
  writeScope?: InvocationWriteScope;
  writeFeedback?: ScopedWriteFeedback[];
}
export type InvocationSource = Pick<ChatSendParams, 'agent' | 'projectPath' | 'sessionKey' | 'resumeSessionId'>;
export function invocationBelongsToSource(call: { source: InvocationSource }, source: { agent: string; projectPath: string; sessionKey?: string; sessionId?: string }) {
  return call.source.agent === source.agent && call.source.projectPath === source.projectPath &&
    (call.source.sessionKey === source.sessionKey || Boolean(source.sessionId && call.source.resumeSessionId === source.sessionId));
}
