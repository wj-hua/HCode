// 参数校验和跨 CLI 权限映射；只读由运行时执行，主 AI 不能借子会话提权。
import { z } from 'zod';
import { AGENTS } from '../../shared/agents.js';
import { INVOCATION_AGENTS, INVOCATION_LIMITS } from '../../shared/agentInvocation.js';
import type { AgentInvocationInput } from '../../shared/agentInvocation.js';
import { DEFAULT_SETTINGS, type ChatSendParams } from '../../shared/types.js';
import { adoptionPath } from '../collaboration/adoption/adoptionContracts.js';
export const invocationInputSchema = z.object({
  agent: z.enum(INVOCATION_AGENTS), prompt: z.string().min(1).max(INVOCATION_LIMITS.maxPromptLength).refine(value => Boolean(value.trim()), '提示词不能为空'),
  mode: z.enum(['read-only', 'execute']), model: z.string().min(1).optional(), continueInvocationId: z.string().uuid().optional(),
}).strict();
export const invocationWriteScopeSchema = z.object({ batchId: z.string().uuid(), taskCount: z.number().int().positive().max(INVOCATION_LIMITS.maxParallelTasks).optional(), taskKey: z.string().trim().min(1).max(120),
  allowedPaths: z.array(adoptionPath.refine(path => !/[\*?\[\]]/.test(path), '文件范围不支持通配符')).min(1).max(INVOCATION_LIMITS.maxWritePaths),
}).strict();
// 原生线程冻结了单项和批量的目标枚举，两套目录共用其余校验。
export const CODEX_CLI_TARGETS = ['claude', 'codex', 'agy'] as const;
export const cliInvocationSchema = invocationInputSchema.extend({ agent: z.enum(CODEX_CLI_TARGETS) });

function parallelSchema(agent: typeof invocationInputSchema.shape.agent | typeof cliInvocationSchema.shape.agent) {
  const task = z.object({
    taskKey: invocationWriteScopeSchema.shape.taskKey, agent, prompt: invocationInputSchema.shape.prompt,
    model: invocationInputSchema.shape.model, allowedPaths: invocationWriteScopeSchema.shape.allowedPaths,
  }).strict();
  return z.object({ tasks: z.array(task).min(1).max(INVOCATION_LIMITS.maxParallelTasks)
    .refine(tasks => new Set(tasks.map(task => task.taskKey)).size === tasks.length, '任务键重复') }).strict();
}
export const parallelInvocationSchema = parallelSchema(invocationInputSchema.shape.agent);
export const cliParallelInvocationSchema = parallelSchema(cliInvocationSchema.shape.agent);
const sourceSchema = z.object({ agent: z.enum(INVOCATION_AGENTS), sessionKey: z.string(), projectPath: z.string(), permissionMode: z.string(), resumeSessionId: z.string().optional(), model: z.string().optional(), effort: z.string().optional(), codexSpeed: z.string().optional() });
export const invocationSchema = z.object({
  id: z.string().uuid(), seq: z.number().int().positive(), createdAt: z.number(), source: sourceSchema, sourceTurnId: z.string(), input: invocationInputSchema,
  sessionKey: z.string().uuid(), nativeSessionId: z.string().optional(), status: z.enum(['running', 'stopping', 'succeeded', 'failed', 'cancelled', 'interrupted']),
  output: z.string().optional(), error: z.string().optional(), usage: z.record(z.string(), z.unknown()).optional(),
  writeScope: invocationWriteScopeSchema.optional(),
  writeFeedback: z.array(z.object({ code: z.string(), path: z.string(), error: z.string(), guidance: z.string() }).strict()).optional(),
});
// 保留同一 CLI 的模式。Codex 的工作区模式可直接执行命令，不能用来承接仅自动接受编辑的授权。
const APPROVAL = { claude: 'default', codex: 'untrusted', agy: 'default' };
const AUTO_EDITS = { ...APPROVAL, claude: 'acceptEdits', agy: 'accept-edits' };
const WORKSPACE = { ...AUTO_EDITS, codex: 'on-request' };
const FULL_ACCESS = { claude: 'bypassPermissions', codex: 'full-access', agy: 'bypass' };

/** 能力查询和派发共用映射。计划、只读没有普通执行权限，未知或错配的来源不能沿用其他 CLI 的授权。 */
export function inheritedPermissions(source: Pick<ChatSendParams, 'agent' | 'permissionMode'>) {
  const { agent, permissionMode } = source;
  if (!AGENTS[agent].permissionModes.some(option => option.mode === permissionMode)) {
    throw new Error('主会话权限与当前 AI 不匹配，无法委派');
  }
  switch (permissionMode) {
    case 'plan': case 'read-only': return undefined;
    // Harness 的高权限选项只允许连接已有环境，不授权其他智能体免审批执行。
    case 'workspace-write': case 'harness': case 'harness-full':
    case 'default': case 'untrusted': return APPROVAL;
    case 'acceptEdits': case 'accept-edits': return AUTO_EDITS;
    case 'on-request': return WORKSPACE;
    case 'bypassPermissions': case 'full-access': case 'bypass': return FULL_ACCESS;
    default: throw new Error('当前主会话权限尚未支持委派');
  }
}

export type DelegationDefaults = Pick<typeof DEFAULT_SETTINGS.defaultPermissionModes, 'api' | 'dsh'>;

/** 目标的默认权限是上限。Harness 的原生工具不受 HCode 文件工具约束，仍要求来源完全放行。 */
export function channelPermission(permissions: ReturnType<typeof inheritedPermissions>, target: 'api' | 'dsh', defaults: DelegationDefaults) {
  if (!permissions) return undefined;
  if (target === 'dsh' && permissions !== FULL_ACCESS) return undefined;
  const mode = defaults[target];
  if (!AGENTS[target].permissionModes.some(option => option.mode === mode)) throw Error('目标默认权限无效');
  if (mode === 'full-access' && permissions !== FULL_ACCESS) return 'workspace-write';
  return mode;
}

/** 文件范围任务也须有写入授权，但它和严格只读都由宿主工具限制，不能把完全放行传给隔离运行时。 */
export function invocationPermission(source: ChatSendParams, input: AgentInvocationInput, scoped = false, defaults: DelegationDefaults = DEFAULT_SETTINGS.defaultPermissionModes) {
  const permissions = inheritedPermissions(source);
  if (input.mode === 'execute' && !permissions) throw new Error('当前会话处于只读或计划模式，不能委派代码执行');
  if (input.agent === 'dsh' || input.agent === 'api') {
    if (scoped || input.mode !== 'execute') throw new Error('Harness 与 API 未接入受限研究或文件隔离');
    const mode = channelPermission(permissions, input.agent, defaults);
    if (!mode) throw new Error('Harness 的原生工具审批由桌面端管理，仅允许完全放行的主会话委派');
    return mode;
  }
  if (input.mode === 'execute' && !scoped && permissions) return permissions[input.agent];
  return input.agent === 'codex' ? 'read-only' : 'default';
}
