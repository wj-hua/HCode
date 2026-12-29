// 普通委派的 CLI 准入与模型发现；读取 Provider 元数据，不启动模型回合或替换用户选定的模型。
import { INVOCATION_AGENTS, type AgentInvocationInput, type InvocationAgent } from '../../shared/agentInvocation.js';
import { inheritedPermissions, channelPermission, type DelegationDefaults } from './invocationContracts.js';
import { DEFAULT_SETTINGS, type ChatSendParams } from '../../shared/types.js';
import { AGENTS } from '../../shared/agents.js';
import type { AgentRegistry } from '../agents/registry.js';
import { AGY_COLLABORATION_VERSION, GEMINI_MODEL_PREFIX } from '../agents/agy/agyResearchSession.js';
import { isCodexResearchVersion } from '../sessions/researchRuntime.js';

const AGY_READ_ONLY_VERSIONS: readonly string[] = [AGY_COLLABORATION_VERSION, '1.4.3'];
const AGY_LIMITATION = 'agy 普通委派通过 ACP 支持交互审批。仅严格只读和强制文件隔离依赖已验证的无头版本，隔离时需审批的操作会被拒绝。';

/** 只读角色的 CLI 协议单独准入；普通执行继续使用 Provider 的原生权限与生命周期。 */
function agyReadOnlySupported(version: string | undefined, platform: NodeJS.Platform) {
  return platform === 'darwin' && version !== undefined && AGY_READ_ONLY_VERSIONS.includes(version);
}

/** 模型列表失败作为目标不可用原因展示，不把失败伪装为没有模型。 */
export async function listInvocationTargets(agents: AgentRegistry, source: ChatSendParams, background: boolean, targets: readonly InvocationAgent[] = INVOCATION_AGENTS, platform: NodeJS.Platform = process.platform, defaults: DelegationDefaults = DEFAULT_SETTINGS.defaultPermissionModes) {
  const permissions = inheritedPermissions(source);
  const canExecute = Boolean(permissions);
  const scopedSource = source.agent !== 'api' && source.agent !== 'dsh';
  const parallelExecution = ordinaryParallelGuidance(canExecute, background, scopedSource);
  return Promise.all(targets.map(async agent => {
    try {
      const provider = agents.get(agent);
      const status = await provider.getStatus();
      if (!status.found) return { agent, available: false, reason: status.error ?? `未安装 ${AGENTS[agent].name} CLI` };
      const models = await provider.listModels();
      const selectableModels = agent === 'agy' ? models.filter(model => model.value.startsWith(GEMINI_MODEL_PREFIX)) : models;
      if (agent === 'agy' && !selectableModels.length) return { agent, available: false, reason: 'agy 未返回可用 Gemini 模型', limitation: AGY_LIMITATION };
      if (agent === 'dsh' || agent === 'api') {
        const inheritedPermissionMode = channelPermission(permissions, agent, defaults);
        const allowed = Boolean(inheritedPermissionMode);
        return { agent, available: true, canExecute: allowed, canReadOnly: false, canExecuteScopedParallel: false,
          canExecuteParallel: allowed && background, models: selectableModels.filter(model => model.value),
          inheritedPermissionMode,
          limitation: agent === 'api' ? '指定渠道模型，按 inheritedPermissionMode 使用本地工具，工具结果会发给提供商' : '仅完全放行的主会话可委派，原生权限和审批由 Harness 管理' };
      }
      const canReadOnly = agent === 'codex' ? isCodexResearchVersion(status.version) : agent !== 'agy' || agyReadOnlySupported(status.version, platform);
      return {
        agent, available: true, version: status.version, canReadOnly,
        canExecute, canExecuteParallel: canExecute && background, canExecuteScopedParallel: canExecute && canReadOnly && scopedSource,
        ...(permissions ? { inheritedPermissionMode: permissions[agent] } : {}),
        parallelExecution,
        models: selectableModels,
        ...(agent === 'agy' ? { limitation: AGY_LIMITATION } : {}),
      };
    } catch (error) {
      return { agent, available: false, reason: `CLI 能力读取失败：${error instanceof Error ? error.message : String(error)}` };
    }
  }));
}

// 普通并行只依赖主会话的权限和后台工具，旧 Codex 线程的工具目录固定为同步协议。
function ordinaryParallelGuidance(canExecute: boolean, background: boolean, scopedSource: boolean) {
  if (!canExecute) return '当前主会话只允许严格只读委派，先检查 canReadOnly。';
  if (!background) return '当前旧 Codex 线程的 call_agent 同步返回。普通后台并行需新建会话。';
  if (!scopedSource) return '逐项调用 hcode_call_agent，再用 hcode_await_agent_result 等待各任务。当前来源不支持强制文件隔离。';
  return '普通并行逐项调用 call_agent（execute），全部派发后再按各自的 invocationId 等待。仅强制文件隔离用 call_agents 并检查 canExecuteScopedParallel。';
}

/** 强制文件隔离依赖可核验的受限运行时，不能以普通原生执行替代。 */
export async function validateScopedInvocationTarget(agents: AgentRegistry, input: AgentInvocationInput) {
  await validateInvocationTarget(agents, { ...input, mode: 'read-only' });
  const status = await agents.get(input.agent).getStatus();
  if (input.agent === 'codex' && !isCodexResearchVersion(status.version)) throw new Error(`Codex ${status.version ?? '未知版本'} 尚未通过文件范围受限执行验证，不能降级为普通执行`);
}

/** 发送前重核对目标与 Gemini 模型；不自动降级、换模型或扩大权限。 */
export async function validateInvocationTarget(agents: AgentRegistry, input: AgentInvocationInput, platform: NodeJS.Platform = process.platform) {
  const provider = agents.get(input.agent);
  const status = await provider.getStatus();
  if (!status.found) throw new Error(status.error ?? `未安装 ${AGENTS[input.agent].name} CLI`);
  if (input.agent === 'codex' && input.mode === 'read-only' && !isCodexResearchVersion(status.version)) throw new Error(`Codex ${status.version ?? '未知版本'} 尚未通过研究隔离验证，不能改用普通执行`);
  if (input.agent === 'api' || input.agent === 'dsh') {
    if (input.mode !== 'execute') throw new Error('该目标不支持严格只读或文件隔离');
    if (!input.model || !(await provider.listModels()).some(item=>item.value===input.model)) throw new Error('请先选择目标返回的渠道模型');
    return;
  }
  if (input.agent !== 'agy') return;
  if (input.mode === 'read-only' && !agyReadOnlySupported(status.version, platform)) throw new Error(`agy ${status.version ?? '未知版本'} 在当前平台尚未验证只读委派，不能改用普通执行`);
  const models = (await provider.listModels()).filter(model => model.value.startsWith(GEMINI_MODEL_PREFIX));
  if (!input.model || !models.some(model => model.value === input.model)) throw new Error(`请选择 agy 返回的可用 Gemini 模型；先调用 list_agent_targets。可用模型：${models.map(model => model.value).join('、') || '无'}`);
}

/** 保存实际发送的模型，使调用卡片和续聊使用同一选择。 */
export function invocationWithModel(input: AgentInvocationInput, previous: AgentInvocationInput | undefined, defaultModel: (agent: InvocationAgent) => string): AgentInvocationInput {
  const model = input.model ?? previous?.model ?? defaultModel(input.agent);
  return { ...input, ...(model ? { model } : {}) };
}
