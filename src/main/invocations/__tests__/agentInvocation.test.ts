// 工具公开行为验证：真实执行服务和持久化，只有原生 Provider 传输被替换。
import { callAndWait } from './awaitInvocation.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import type { AgentKind, ChatSendParams } from '../../../shared/types.js';
import type { AgentProvider, AgentSendParams } from '../../agents/types.js';
import { AgentRegistry } from '../../agents/registry.js';
import type { AgentInvocation } from '../../../shared/agentInvocation.js';
import { SessionExecutionService } from '../../sessions/sessionExecutionService.js';
import { InvocationRepository } from '../invocationRepository.js';
import { AgentInvocationService } from '../agentInvocationService.js';
import { callResearchTool } from '../../agents/codex/researchTools.js';
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const source: ChatSendParams = { agent: 'claude', sessionKey: 'source', resumeSessionId: 'native-source', projectPath: '/project', permissionMode: 'bypassPermissions', text: '后面都直接展示了 效果不行 你让codex调整吧' };
async function fixture(outcome: 'succeeded' | 'failed' = 'succeeded', hold = false, acknowledgeStop = true, sendError?: Error, checkpoint = false) {
  const root = await mkdtemp(join(tmpdir(), 'hcode-invoke-')); roots.push(root);
  const sent: AgentSendParams[] = [], updates: AgentInvocation[] = [];
  let execution: SessionExecutionService;
  let finish!: () => void;
  execution = new SessionExecutionService({ prepare: async params => params, failedToSend: () => {}, finishedSending: () => {}, interrupt: async key => {
    if (!acknowledgeStop) return;
    const params = sent.find(entry => entry.sessionKey === key)!;
    execution.acceptOutcome({ sessionKey: key, agent: params.agent, executionTurnId: params.executionTurnId!, outcome: 'cancelled', text: '' });
  }, send: async params => {
    sent.push(params);
    if (sendError) throw sendError;
    if (checkpoint) await params.onNativeSession?.('native-worker');
    finish = () => execution.acceptOutcome({ sessionKey: params.sessionKey, agent: params.agent, executionTurnId: params.executionTurnId!, nativeSessionId: 'native-worker', outcome, text: 'CODEX_ACTUAL_RESULT', ...(outcome === 'failed' ? { error: 'quota exhausted' } : {}) });
    if (!hold) finish();
    return { sessionKey: params.sessionKey };
  } });
  const repository = new InvocationRepository(root);
  const agents = new AgentRegistry(Object.fromEntries((['claude', 'codex', 'agy'] as const).map(kind => [kind, {
    kind, getStatus: async () => ({ kind, found: true, version: kind === 'agy' ? '1.4.3' : '0.164.0' }),
    listModels: async () => [{ value: kind === 'agy' ? 'gemini-fixture' : 'selected-model', label: '已登录模型' }],
  }])) as Record<AgentKind, AgentProvider>);
  const service = new AgentInvocationService(repository, execution, call => updates.push(call), () => 'selected-model', agents);
  const abort = new AbortController();
  const runtime = service.tools(source, 'source-turn', abort.signal);
  return { service, execution, sent, updates, repository, agents, runtime, abort, call: (input: Record<string, unknown>) => callAndWait(runtime, input), finish: () => finish() };
}
it('主 AI 的提示词原样执行，当前项目和权限继承；使用委派编号取回真实结果', async () => {
  const f = await fixture();
  const prompt = '读取补丁并修复双重旋转，保留旧限制。';
  const result = await f.call({ agent: 'codex', mode: 'execute', prompt });
  expect(f.sent[0]).toMatchObject({ agent: 'codex', text: prompt, projectPath: '/project', permissionMode: 'full-access', model: 'selected-model' });
  expect(f.execution.isSubSession(f.sent[0]!.sessionKey)).toBe(true);
  expect(f.execution.isSubSession(source.sessionKey)).toBe(false);
  expect(f.sent[0]?.hosted).toBeUndefined();
  expect(result).toMatchObject({ status: 'succeeded', output: 'CODEX_ACTUAL_RESULT', nativeSessionId: 'native-worker' });
  expect(f.updates.map(call => call.status)).toEqual(['running', 'succeeded']);
  expect(await f.service.list('source')).toHaveLength(1);
});
it('普通会话可直接委派 agy/Gemini，继承完全放行并返回持久化结果', async () => {
  const f = await fixture();
  const result = await f.call({ agent: 'agy', mode: 'execute', model: 'gemini-fixture', prompt: '完成已授权修改' });
  expect(f.sent[0]).toMatchObject({ agent: 'agy', model: 'gemini-fixture', permissionMode: 'bypass', projectPath: '/project', text: '完成已授权修改' });
  expect(f.sent[0]?.research).toBeUndefined();
  expect(result).toMatchObject({ status: 'succeeded', nativeSessionId: 'native-worker' });
  expect((await f.service.list('source'))[0]?.input.agent).toBe('agy');
});
it('目标发现向主 AI 返回原生 Gemini 模型和无头审批限制；不可用模型不发送任务', async () => {
  const f = await fixture();
  const discovery = f.runtime.tools!.find(tool => tool.name === 'list_agent_targets')!;
  const targets = await discovery.execute({});
  expect(targets).toEqual(expect.arrayContaining([expect.objectContaining({ agent: 'agy', available: true, models: [expect.objectContaining({ value: 'gemini-fixture' })], limitation: expect.stringContaining('交互审批') })]));
  const result = await f.call({ agent: 'agy', mode: 'execute', model: 'invented-model', prompt: '任务' });
  expect(result).toMatchObject({ status: 'failed', error: expect.stringContaining('可用 Gemini 模型') });
  expect(f.sent).toHaveLength(0);
});

it('普通 Codex 执行不按版本拦截，未知版本的研究隔离与文件范围委派仍独立拒绝', async () => {
  const f = await fixture();
  f.agents.get('codex').getStatus = async () => ({ kind: 'codex', found: true, version: '0.165.0' });
  const discovery = f.runtime.tools!.find(tool => tool.name === 'list_agent_targets')!;
  expect(await discovery.execute({})).toEqual(expect.arrayContaining([expect.objectContaining({ agent: 'codex', canExecute: true, canReadOnly: false, canExecuteParallel: true, canExecuteScopedParallel: false })]));
  expect(await f.call({ agent: 'codex', mode: 'read-only', prompt: '只读审核' })).toMatchObject({ status: 'failed', error: expect.stringContaining('研究隔离') });
  expect(f.sent).toHaveLength(0);
  expect(await f.call({ agent: 'codex', mode: 'execute', prompt: '已授权执行' })).toMatchObject({ status: 'succeeded' });
  expect(f.sent).toHaveLength(1);
});
it.each(['read-only', 'execute'] as const)('agy %s 续聊保留原生身份与实际模型，不自动使用另一个默认模型', async mode => {
  const f = await fixture();
  const first = await f.call({ agent: 'agy', mode, model: 'gemini-fixture', prompt: '第一步' }) as { invocationId: string };
  await f.call({ agent: 'agy', mode, continueInvocationId: first.invocationId, prompt: '下一步' });
  expect(f.sent[1]).toMatchObject({ agent: 'agy', resumeSessionId: 'native-worker', model: 'gemini-fixture', permissionMode: mode === 'execute' ? 'bypass' : 'default' });
  expect(Boolean(f.sent[1]?.research)).toBe(mode === 'read-only');
  expect(f.sent[1]?.hosted).toBeUndefined();
  await expect(f.call({ agent: 'agy', mode: mode === 'execute' ? 'read-only' : 'execute', continueInvocationId: first.invocationId, prompt: '更换角色' })).rejects.toThrow('不能切换');
});
it('同一主会话切到计划模式后不能再派发 agy 普通任务，严格只读仍走受限运行时', async () => {
  const fixtureData = await fixture();
  const current = { ...source };
  const runtime = fixtureData.service.tools(current, 'limited', new AbortController().signal);
  const task = { agent: 'agy', mode: 'execute', model: 'gemini-fixture', prompt: '按当前审批执行' };
  await callAndWait(runtime, task);
  current.permissionMode = 'plan';
  await expect(callAndWait(runtime, task)).rejects.toThrow('计划模式');
  await callAndWait(runtime, { ...task, mode: 'read-only' });
  expect(fixtureData.sent.map(entry => entry.permissionMode)).toEqual(['bypass', 'default']);
  expect(fixtureData.sent[1]?.research?.root).toBe(current.projectPath);
});
it('agy 未安装或只读协议未验证时明确失败；不降级为普通执行', async () => {
  const f = await fixture();
  const provider = f.agents.get('agy');
  provider.getStatus = async () => ({ kind: 'agy', found: false, error: '未找到 agy 命令' });
  expect(await f.call({ agent: 'agy', mode: 'execute', model: 'gemini-fixture', prompt: '任务' })).toMatchObject({ status: 'failed', error: '未找到 agy 命令' });
  provider.getStatus = async () => ({ kind: 'agy', found: true, version: '9.9.9' });
  expect(await f.call({ agent: 'agy', mode: 'read-only', model: 'gemini-fixture', prompt: '审核' })).toMatchObject({ status: 'failed', error: expect.stringContaining('尚未验证只读') });
  expect(f.sent).toHaveLength(0);
});
it('模型目录读取失败明确回传，不换模型或写入；发现失败也包含原因', async () => {
  const f = await fixture();
  f.agents.get('agy').listModels = async () => { throw new Error('agy 模型目录超时'); };
  expect(await f.call({ agent: 'agy', mode: 'execute', model: 'gemini-fixture', prompt: '任务' })).toMatchObject({ status: 'failed', error: 'agy 模型目录超时' });
  expect(await f.runtime.tools![1]!.execute({})).toEqual(expect.arrayContaining([expect.objectContaining({ agent: 'agy', available: false, reason: expect.stringContaining('模型目录超时') })]));
  expect(f.sent).toHaveLength(0);
});
it('账号只有非 Gemini 模型时不宣称 Gemini 可用，也不自动切到其他模型', async () => {
  const f = await fixture();
  f.agents.get('agy').listModels = async () => [{ value: 'claude-fixture', label: '其他模型' }];
  expect(await f.runtime.tools![1]!.execute({})).toEqual(expect.arrayContaining([expect.objectContaining({ agent: 'agy', available: false, reason: 'agy 未返回可用 Gemini 模型' })]));
  expect(await f.call({ agent: 'agy', mode: 'execute', model: 'claude-fixture', prompt: '任务' })).toMatchObject({ status: 'failed', error: expect.stringContaining('可用 Gemini 模型') });
  expect(f.sent).toHaveLength(0);
});
it('agy 普通调用与受限批次互斥，源取消等待可信子回合终态', async () => {
  const f = await fixture('succeeded', true);
  const pending = f.call({ agent: 'agy', mode: 'execute', model: 'gemini-fixture', prompt: '执行' });
  await vi.waitFor(() => expect(f.sent).toHaveLength(1));
  await expect(callAndWait(f.runtime, { tasks: [{ taskKey: 'write', agent: 'codex', prompt: '限定范围', allowedPaths: ['app.ts'] }] }, 'call_agents')).rejects.toThrow('已有 AI');
  f.abort.abort();
  expect(await pending).toMatchObject({ status: 'cancelled' });
});
it('写入受阻时通过主 AI 工具协议返回占用任务与调整提示词的反馈，不启动第二个任务', async () => {
  const f = await fixture('succeeded', true);
  const prompt = '只修改 Views/Island.swift；业务文件由 Codex 负责，不得改动。';
  const pending = f.call({ agent: 'agy', mode: 'execute', model: 'gemini-fixture', prompt });
  await vi.waitFor(() => expect(f.sent).toHaveLength(1));
  try {
    const response = await callResearchTool(f.runtime, { tool: 'hcode_call_agents', arguments: { tasks: [{ taskKey: 'write', agent: 'codex', prompt: '修改 Views/Island.swift', allowedPaths: ['Views/Island.swift'] }] } });
    expect(response.success).toBe(false);
    const feedback = JSON.parse(response.contentItems[0]!.text);
    expect(feedback).toMatchObject({ code: 'project_write_busy', status: 'blocked', dispatched: false, scope: 'project', conflictingPaths: null,
      blockedBy: [{ invocationId: f.updates[0]!.id, agent: 'agy', status: 'running', prompt }] });
    expect(feedback.guidance.join('\n')).toMatch(/调整提示词/);
    expect(feedback.guidance.join('\n')).toMatch(/同一文件/);
    expect(feedback.guidance.join('\n')).toMatch(/等待/);
    expect(f.sent).toHaveLength(1);
    expect(await f.service.list('source')).toHaveLength(1);
  } finally { f.finish(); await pending; }
});
it('其他源会话收到项目占用原因，但不泄露活动任务的提示词', async () => {
  const f = await fixture('succeeded', true);
  const pending = f.call({ agent: 'codex', mode: 'execute', prompt: '当前源会话的完整私有任务资料' });
  await vi.waitFor(() => expect(f.sent).toHaveLength(1));
  try {
    const other = f.service.tools({ ...source, sessionKey: 'other', resumeSessionId: 'other-native' }, 'other-turn', new AbortController().signal);
    const response = await callResearchTool(other, { tool: 'hcode_call_agents', arguments: { tasks: [{ taskKey: 'write', agent: 'codex', prompt: '另一个会话的写入', allowedPaths: ['test.ts'] }] } });
    expect(response.success).toBe(false);
    const feedback = JSON.parse(response.contentItems[0]!.text);
    expect(feedback.blockedBy[0]).toMatchObject({ agent: 'codex', status: 'running' });
    expect(feedback.blockedBy[0]).not.toHaveProperty('prompt');
    expect(response.contentItems[0]!.text).not.toContain('完整私有任务资料');
    expect(f.sent).toHaveLength(1);
  } finally { f.finish(); await pending; }
});
it('查询模型期间取消，不启动 CLI，并将尚未派发的调用标为取消', async () => {
  const f = await fixture();
  let finish!: () => void;
  const waiting = new Promise<void>(resolve => { finish = resolve; });
  let queried = false;
  f.agents.get('agy').listModels = async () => { queried = true; await waiting; return [{ value: 'gemini-fixture', label: 'Gemini' }]; };
  const pending = f.call({ agent: 'agy', mode: 'execute', model: 'gemini-fixture', prompt: '执行' });
  await vi.waitFor(() => expect(queried).toBe(true));
  f.abort.abort(); finish();
  expect(await pending).toMatchObject({ status: 'cancelled' });
  expect(f.sent).toHaveLength(0);
});
it('只读审核设置真正受限运行时，源会话不能借工具突破计划模式', async () => {
  const f = await fixture();
  await f.call({ agent: 'codex', mode: 'read-only', prompt: '只审核' });
  expect(f.sent[0]?.research).toMatchObject({ root: '/project' });
  expect(f.sent[0]?.permissionMode).toBe('read-only');
  const tools = f.service.tools({ ...source, permissionMode: 'plan' }, 'plan-turn', new AbortController().signal);
  await expect(tools.tools![0]!.execute({ agent: 'codex', mode: 'execute', prompt: '写入' })).rejects.toThrow('计划模式');
});
it('失败回传明确状态和原生错误，不做自动互审或假成功', async () => {
  const f = await fixture('failed');
  expect(await f.call({ agent: 'codex', mode: 'execute', prompt: '修复' })).toMatchObject({ status: 'failed', error: 'quota exhausted' });
  expect(f.sent).toHaveLength(1);
});
it('CLI 启动失败返回 failed 和具体原因，不伪装成已启动或已完成', async () => {
  const f = await fixture('succeeded', false, true, new Error('CLI unavailable'));
  expect(await f.call({ agent: 'codex', mode: 'execute', prompt: '任务' })).toMatchObject({ status: 'failed', error: 'CLI unavailable' });
});
it('完成后可以续接同一个子会话，不能接管其他源会话的记录', async () => {
  const f = await fixture();
  const result = await f.call({ agent: 'codex', mode: 'execute', prompt: '第一步' }) as { invocationId: string };
  await f.call({ agent: 'codex', mode: 'execute', prompt: '下一步', continueInvocationId: result.invocationId });
  expect(f.sent[1]?.resumeSessionId).toBe('native-worker');
  const other = f.service.tools({ ...source, sessionKey: 'other', resumeSessionId: 'other-native' }, 'other-turn', new AbortController().signal);
  await expect(other.tools![0]!.execute({ agent: 'codex', mode: 'execute', prompt: '跨会话', continueInvocationId: result.invocationId })).rejects.toThrow('当前源会话');
});
it('源回合取消会传播到所有普通并行子会话，旧闭包不能派发新任务', async () => {
  const data = await fixture('succeeded', true);
  const first = await data.runtime.tools![0]!.execute({ agent: 'codex', mode: 'execute', prompt: '改业务' }) as { invocationId: string };
  const second = await data.runtime.tools![0]!.execute({ agent: 'claude', mode: 'execute', prompt: '改界面' }) as { invocationId: string };
  await vi.waitFor(() => expect(data.sent).toHaveLength(2));
  const wait = data.runtime.tools!.find(tool => tool.name === 'await_agent_result')!;
  const pending = Promise.all([first, second].map(receipt => wait.execute({ id: receipt.invocationId })));
  data.abort.abort();
  expect(await pending).toMatchObject([{ status: 'cancelled' }, { status: 'cancelled' }]);
  await expect(data.call({ agent: 'codex', mode: 'read-only', prompt: '迟到请求' })).rejects.toThrow('取消');
});
it('重启不会把磁盘上的 running 当成继续执行或已成功', async () => {
  const f = await fixture();
  const call: AgentInvocation = { id: randomUUID(), seq: 1, createdAt: 1, source, sourceTurnId: 'old-turn', input: { agent: 'codex', mode: 'execute', prompt: '旧任务' }, sessionKey: randomUUID(), status: 'running' };
  await f.repository.save(call);
  expect((await f.service.list('source'))[0]).toMatchObject({ status: 'interrupted', error: expect.stringContaining('未自动续跑') });
  expect(f.sent).toHaveLength(0);
});
it.each(['running', 'stopping', 'interrupted', 'cancelled', 'failed'] as const)('重启后查询 %s 调用并续接原生 Codex 身份，保留原任务和模型', async status => {
  const f = await fixture();
  const saved: AgentInvocation = { id: randomUUID(), seq: 1, createdAt: 1, source, sourceTurnId: 'old-turn', input: { agent: 'codex', mode: 'execute', model: 'selected-model', prompt: '实现原任务，已有部分修改' }, sessionKey: randomUUID(), nativeSessionId: 'native-worker', status };
  await f.repository.save(saved);
  const restarted = new AgentInvocationService(f.repository, f.execution, () => {}, () => 'different-default', f.agents);
  const runtime = restarted.tools({ ...source, sessionKey: 'reopened-source', text: '继续' }, 'new-turn', new AbortController().signal);
  const discover = runtime.tools!.find(tool => tool.name === 'list_agent_invocations');
  expect(discover).toBeDefined();
  expect(await discover!.execute({})).toMatchObject({ invocations: [{ invocationId: saved.id, nativeSessionId: 'native-worker', prompt: saved.input.prompt, canContinue: true }] });
  expect(f.sent).toHaveLength(0);
  const result = await callAndWait(runtime, { agent: 'codex', mode: 'execute', prompt: '继续原任务，先检查已有修改', continueInvocationId: saved.id });
  expect(result).toMatchObject({ status: 'succeeded', nativeSessionId: 'native-worker' });
  expect(f.sent).toHaveLength(1);
  expect(f.sent[0]).toMatchObject({ resumeSessionId: 'native-worker', model: 'selected-model' });
  expect((await f.repository.load(saved.id)).status).toBe(status);
  const latest = await discover!.execute({}) as { invocations: { invocationId: string }[] };
  expect(latest.invocations).toHaveLength(1);
  expect(latest.invocations[0]!.invocationId).not.toBe(saved.id);
  await expect(runtime.tools![0]!.execute({ agent: 'codex', mode: 'execute', prompt: '重复旧任务', continueInvocationId: saved.id })).rejects.toThrow('后续调用');
  expect(f.sent).toHaveLength(1);
});
it('运行中即保存原生线程 ID，意外退出前已有可恢复关联', async () => {
  const f = await fixture('succeeded', true, true, undefined, true);
  const pending = f.call({ agent: 'codex', mode: 'execute', prompt: '长任务' });
  try {
    await vi.waitFor(async () => expect((await f.repository.list())[0]).toMatchObject({ status: 'running', nativeSessionId: 'native-worker' }));
  } finally { f.finish(); await pending; }
});
it('查询只返回当前来源；缺少原生身份的旧记录明确阻止恢复，不新开线程', async () => {
  const f = await fixture();
  const saved: AgentInvocation = { id: randomUUID(), seq: 1, createdAt: 1, source, sourceTurnId: 'old-turn', input: { agent: 'codex', mode: 'execute', prompt: '未保存身份的旧任务' }, sessionKey: randomUUID(), status: 'running' };
  await f.repository.save(saved);
  await f.repository.save({ ...saved, id: randomUUID(), source: { ...source, projectPath: '/another-project' }, nativeSessionId: 'other' });
  const discover = f.runtime.tools!.find(tool => tool.name === 'list_agent_invocations');
  expect(discover).toBeDefined();
  expect(await discover!.execute({})).toMatchObject({ invocations: [{ invocationId: saved.id, canContinue: false, blockedReason: expect.stringContaining('原生会话') }] });
  await expect(f.call({ agent: 'codex', mode: 'execute', prompt: '继续', continueInvocationId: saved.id })).rejects.toThrow('原生会话');
  expect(f.sent).toHaveLength(0);
});
it('未完成任务不能借恢复切换执行模式或突破当前来源权限', async () => {
  const f = await fixture();
  const saved: AgentInvocation = { id: randomUUID(), seq: 1, createdAt: 1, source, sourceTurnId: 'old-turn', input: { agent: 'codex', mode: 'execute', prompt: '旧任务' }, sessionKey: randomUUID(), nativeSessionId: 'native-worker', status: 'interrupted' };
  await f.repository.save(saved);
  await expect(f.call({ agent: 'codex', mode: 'read-only', prompt: '继续', continueInvocationId: saved.id })).rejects.toThrow('保持原执行模式');
  const runtime = f.service.tools({ ...source, permissionMode: 'plan' }, 'new-turn', new AbortController().signal);
  await expect(runtime.tools![0]!.execute({ agent: 'codex', mode: 'execute', prompt: '继续', continueInvocationId: saved.id })).rejects.toThrow('计划模式');
  expect(f.sent).toHaveLength(0);
});
it.each(['read-only', 'execute'] as const)('同一原生会话恢复尚未结束时，%s 不可并行续跑', async mode => {
  const f = await fixture('succeeded', true);
  const saved: AgentInvocation = { id: randomUUID(), seq: 1, createdAt: 1, source, sourceTurnId: 'old-turn', input: { agent: 'codex', mode, prompt: '旧研究任务' }, sessionKey: randomUUID(), nativeSessionId: 'native-worker', status: 'interrupted' };
  await f.repository.save(saved);
  const pending = f.call({ agent: 'codex', mode, prompt: '继续', continueInvocationId: saved.id });
  try {
    await vi.waitFor(() => expect(f.sent).toHaveLength(1));
    await expect(f.call({ agent: 'codex', mode, prompt: '重复继续', continueInvocationId: saved.id })).rejects.toThrow('仍在运行');
    expect(f.sent).toHaveLength(1);
  } finally { f.finish(); await pending; }
});
it('停止未获确认时仍保留项目写入锁，迟到原生终态之后才允许新调用', async () => {
  const f = await fixture('succeeded', true, false);
  const pending = f.call({ agent: 'codex', mode: 'execute', prompt: '执行' });
  while (!f.sent.length) await new Promise(resolve => setTimeout(resolve, 1));
  vi.useFakeTimers();
  try {
    f.abort.abort();
    const duringStop = f.service.tools(source, 'during-stop', new AbortController().signal);
    await expect(duringStop.tools![0]!.execute({ agent: 'claude', mode: 'execute', prompt: '停止等待时的写入' })).rejects.toThrow('停止未确认');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await pending).toMatchObject({ status: 'interrupted', error: expect.stringContaining('未收到原生中断确认') });
    const runtime = f.service.tools(source, 'next-turn', new AbortController().signal);
    await expect(runtime.tools![0]!.execute({ agent: 'codex', mode: 'execute', prompt: '新写入' })).rejects.toThrow('停止未确认');
    f.finish();
    const next = callAndWait(runtime, { agent: 'codex', mode: 'execute', prompt: '已确认后的写入' });
    await vi.waitFor(() => expect(f.sent).toHaveLength(2));
    f.finish();
    expect(await next).toMatchObject({ status: 'succeeded' });
  } finally { vi.useRealTimers(); }
});
it('sessionParentLinks 导出实时父子关联，重启恢复后的未终结记录标记为 interrupted', async () => {
  const f = await fixture('succeeded', true, true, undefined, true);
  const stale: AgentInvocation = {
    id: randomUUID(), seq: 1, createdAt: 10, source, sourceTurnId: 'old-turn',
    input: { agent: 'agy', mode: 'execute', prompt: '上次中断的任务' },
    sessionKey: randomUUID(), nativeSessionId: 'stale-worker', status: 'running',
  };
  await f.repository.save(stale);

  const pending = f.call({ agent: 'codex', mode: 'execute', prompt: '运行中的子会话' });
  try {
    await vi.waitFor(() => expect(f.sent).toHaveLength(1));
    const during = await f.service.sessionParentLinks();
    expect(during).toEqual(expect.arrayContaining([
      expect.objectContaining({ childAgent: 'agy', childSessionId: 'stale-worker', parentAgent: 'claude', parentSessionId: 'native-source', status: 'interrupted' }),
      expect.objectContaining({ childAgent: 'codex', childSessionId: 'native-worker', parentAgent: 'claude', parentSessionId: 'native-source', status: 'running' }),
    ]));
  } finally {
    f.finish();
    await pending;
  }

  const after = await f.service.sessionParentLinks();
  expect(after).toEqual(expect.arrayContaining([
    expect.objectContaining({ childAgent: 'codex', childSessionId: 'native-worker', parentAgent: 'claude', parentSessionId: 'native-source', status: 'succeeded' }),
  ]));
});
