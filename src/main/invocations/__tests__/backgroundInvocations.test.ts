// 从普通会话的宿主工具入口验证委派与插话交错，仅替换 CLI 传输。
import { afterEach, expect, it, vi } from 'vitest';
import { callResearchTool } from '../../agents/codex/researchTools.js';
import { parallelInvocationFixture } from './parallelInvocationFixture.js';
import { mergeHosted, type HostedRuntime } from '../../sessions/researchRuntime.js';
import { ORDINARY_TURN_COMPLETED, SessionExecutionService } from '../../sessions/sessionExecutionService.js';
import type { AgentSendParams } from '../../agents/types.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

async function fixture() {
  const data = await parallelInvocationFixture();
  const gate = Promise.withResolvers<string>();
  data.handle(async () => gate.promise);
  cleanups.push(async () => { gate.resolve('DONE'); await data.cleanup(); });
  const runtime = mergeHosted([data.runtime, { root: data.project, tools: [], memoryInstructions: 'memory' }])!;
  return { ...data, gate, runtime };
}

function run(runtime: HostedRuntime, name: string, input: Record<string, unknown>) {
  const tool = runtime.tools!.find(item => item.name === name);
  if (!tool) throw new Error('缺少工具 ' + name);
  return tool.execute(input);
}
const task = { agent: 'agy', model: 'gemini-fixture', mode: 'execute', prompt: '实现 UI' };
const wait = (runtime: HostedRuntime, id: string) => run(runtime, 'await_agent_result', { id });

it('多路验证先取得两项独立编号，Claude 和新版 Gemini 以主会话权限同时运行并可逆序回收', async () => {
  const data = await fixture();
  data.agents.get('agy').getStatus = async () => ({ kind: 'agy', found: true, version: '1.6.1' });
  const runtime = data.service.tools({ ...data.source, agent: 'codex', permissionMode: 'untrusted' }, 'review', data.abort.signal);
  const replay = { agent: 'claude', mode: 'execute', prompt: '验证输入回放，禁止修改文件' };
  const clarity = { ...task, prompt: '验证文字清晰度，禁止修改文件' };
  data.handle(async input => input.agent === 'claude' ? data.gate.promise : '清晰度已验证');
  const first = await run(runtime, 'call_agent', replay) as { invocationId: string };
  const second = await run(runtime, 'call_agent', clarity) as { invocationId: string };
  expect(second.invocationId).not.toBe(first.invocationId);
  expect(await wait(runtime, second.invocationId)).toMatchObject({ status: 'succeeded', output: '清晰度已验证' });
  expect(data.sent).toMatchObject([
    { agent: 'claude', permissionMode: 'default', text: replay.prompt },
    { agent: 'agy', permissionMode: 'default', text: clarity.prompt },
  ]);
  expect(data.sent.every(input => !input.research && !input.hosted)).toBe(true);
  expect(data.sent[0]!.sessionKey).not.toBe(data.sent[1]!.sessionKey);
  expect(data.service.locksPermission(data.source.sessionKey)).toBe(true);
  const pending = wait(runtime, first.invocationId);
  runtime.onSteer!();
  expect(await pending).toMatchObject({ status: 'running', reason: 'steered' });
  data.gate.resolve('回放已验证');
  expect(await wait(runtime, first.invocationId)).toMatchObject({ status: 'succeeded', output: '回放已验证' });
  expect(data.service.locksPermission(data.source.sessionKey)).toBe(false);
});

it('普通并行能力与强制文件隔离分别报告，旧 Codex 同步入口不能承诺后台等待', async () => {
  const data = await fixture();
  data.agents.get('agy').getStatus = async () => ({ kind: 'agy', found: true, version: '1.6.1' });
  data.agents.get('codex').getStatus = async () => ({ kind: 'codex', found: true, version: '0.177.4' });
  const runtime = data.service.tools({ ...data.source, agent: 'codex', permissionMode: 'full-access' }, 'review', data.abort.signal);
  expect(await run(runtime, 'list_agent_targets', {})).toMatchObject([
    { agent: 'claude', canExecuteParallel: true, canExecuteScopedParallel: true },
    { agent: 'codex', canExecuteParallel: true, canExecuteScopedParallel: false, canReadOnly: false },
    { agent: 'agy', canExecuteParallel: true, canExecuteScopedParallel: false, canReadOnly: false },
    { agent: 'dsh', canExecuteParallel: true, canExecuteScopedParallel: false, canReadOnly: false },
    { agent: 'api', canExecuteParallel: true, canExecuteScopedParallel: false, canReadOnly: false },
  ]);
  expect(runtime.instructions).toContain('先逐项调用 call_agent');
  expect(runtime.instructions).not.toContain('占用项目写入锁');
  expect(runtime.legacyCodex!.instructions).not.toContain('await_agent_result');
  expect(await run(runtime.legacyCodex!, 'list_agent_targets', {})).toMatchObject([
    { canExecuteParallel: false, canExecuteScopedParallel: true }, { canExecuteParallel: false }, { canExecuteParallel: false },
    { agent:'dsh',canExecuteParallel:false }, { agent:'api',canExecuteParallel:false },
  ]);
  await expect(data.batch()).rejects.toThrow('尚未验证只读');
  expect(data.sent).toHaveLength(0);
});

it('Codex 工具返回第二项的模型错误，第一项仍能按原编号取回结果', async () => {
  const data = await fixture();
  const runtime = data.service.tools({ ...data.source, agent: 'codex', permissionMode: 'full-access' }, 'verify', data.abort.signal);
  const invoke = (input: Record<string, unknown>) => callResearchTool(runtime, { tool: 'hcode_call_agent', arguments: input });
  const first = await invoke({ agent: 'claude', mode: 'execute', prompt: '检查输入回放' });
  const receipt = JSON.parse(first.contentItems[0]!.text);
  expect(receipt).toMatchObject({ status: 'running', invocationId: expect.any(String) });
  const second = await invoke({ ...task, model: 'gemini-missing' });
  expect(JSON.parse(second.contentItems[0]!.text)).toMatchObject({ status: 'failed', error: expect.stringContaining('可用 Gemini 模型') });
  data.gate.resolve('回放完成');
  const result = await callResearchTool(runtime, { tool: 'hcode_await_agent_result', arguments: { id: receipt.invocationId } });
  expect(JSON.parse(result.contentItems[0]!.text)).toMatchObject({ status: 'succeeded', output: '回放完成' });
  expect(data.sent).toHaveLength(1);
  expect(data.sent[0]!.permissionMode).toBe('bypassPermissions');
});

it('同一 AI 独立任务可以并行，单项取消不影响另一项审批与结果', async () => {
  const data = await fixture();
  const first = await run(data.runtime, 'call_agent', task) as { invocationId: string };
  const second = await run(data.runtime, 'call_agent', { ...task, prompt: '验证业务' }) as { invocationId: string };
  await vi.waitFor(() => expect(data.sent).toHaveLength(2));
  await data.service.cancel(first.invocationId);
  expect(await wait(data.runtime, first.invocationId)).toMatchObject({ status: 'cancelled' });
  expect(data.service.permissionDelegation(data.sent[0]!.sessionKey)).toBeUndefined();
  expect(data.service.permissionDelegation(data.sent[1]!.sessionKey)?.agent).toBe('agy');
  data.gate.resolve('验证通过');
  expect(await wait(data.runtime, second.invocationId)).toMatchObject({ status: 'succeeded', output: '验证通过' });
});

it('同项目的不同主会话可并行派发相同任务，但不能互读结果', async () => {
  const data = await fixture();
  const other = data.service.tools({ ...data.source, sessionKey: 'other', resumeSessionId: 'another' }, 'other', data.abort.signal);
  const first = await run(data.runtime, 'call_agent', task) as { invocationId: string };
  const second = await run(other, 'call_agent', task) as { invocationId: string };
  await vi.waitFor(() => expect(data.sent).toHaveLength(2));
  await expect(wait(other, first.invocationId)).rejects.toThrow('当前源会话');
  await expect(wait(data.runtime, second.invocationId)).rejects.toThrow('当前源会话');
  const pending = [wait(data.runtime, first.invocationId), wait(other, second.invocationId)];
  data.abort.abort();
  expect(await Promise.all(pending)).toMatchObject([{ status: 'cancelled' }, { status: 'cancelled' }]);
});

it('主会话先取得凭据，两次插话都能释放等待，子会话仍只执行一次并返回真实结果', async () => {
  const data = await fixture();
  const receipt = await run(data.runtime, 'call_agent', task) as { invocationId: string };
  expect(receipt).toMatchObject({ status: 'running', invocationId: expect.any(String) });
  await vi.waitFor(() => expect(data.sent).toHaveLength(1));
  const other = data.service.tools({ ...data.source, sessionKey: 'other', resumeSessionId: 'another' }, 'other', data.abort.signal);
  await expect(wait(other, receipt.invocationId)).rejects.toThrow('当前源会话');
  const pending = wait(data.runtime, receipt.invocationId);
  data.runtime.onSteer!();
  expect(await pending).toMatchObject({ status: 'running', reason: 'steered' });
  data.runtime.onSteer!();
  expect(await wait(data.runtime, receipt.invocationId)).toMatchObject({ status: 'running', reason: 'steered' });
  expect(data.updates.at(-1)?.status).toBe('running');
  await expect(run(data.runtime, 'call_agent', task)).rejects.toThrow('duplicate_invocation');
  const completed = wait(data.runtime, receipt.invocationId);
  data.gate.resolve('ACTUAL_RESULT');
  expect(await completed).toMatchObject({ status: 'succeeded', output: 'ACTUAL_RESULT' });
  expect(data.sent).toHaveLength(1);
});

it('并行委派可被插话唤醒，单独停止一个子任务不影响另一项或伪造整批成功', async () => {
  const data = await fixture();
  const receipt = await run(data.runtime, 'call_agents', { tasks: data.tasks }) as { batchId: string };
  expect(receipt).toMatchObject({ status: 'running', batchId: expect.any(String) });
  await vi.waitFor(() => expect(data.sent).toHaveLength(2));
  const pending = wait(data.runtime, receipt.batchId);
  data.runtime.onSteer!();
  expect(await pending).toMatchObject({ status: 'running' });
  await data.service.cancel(data.updates[0]!.id);
  data.gate.resolve('OTHER_DONE');
  expect(await wait(data.runtime, receipt.batchId)).toMatchObject({ status: 'incomplete', results: expect.arrayContaining([
    expect.objectContaining({ status: 'cancelled' }), expect.objectContaining({ status: 'succeeded', output: 'OTHER_DONE' }),
  ]) });
});

it('主回合正常结束只关闭旧工具，新回合可以接着等待后台任务', async () => {
  const data = await fixture();
  let sent!: AgentSendParams;
  const source = new SessionExecutionService({
    prepare: async input => input, failedToSend: () => {}, finishedSending: () => {}, interrupt: async () => {},
    ordinaryTools: (params, turnId, signal) => data.service.tools(params, turnId, signal),
    send: async input => { sent = input; return { sessionKey: input.sessionKey }; },
  });
  await source.send(data.source);
  const old = sent.hosted!;
  const receipt = await run(old, 'call_agent', task) as { invocationId: string };
  await vi.waitFor(() => expect(data.sent).toHaveLength(1));
  source.acceptOutcome({ sessionKey: sent.sessionKey, agent: sent.agent, executionTurnId: sent.executionTurnId!, outcome: 'succeeded', text: '已收到插话' });
  await expect(run(old, 'call_agent', task)).rejects.toThrow('结束');
  await source.send({ ...data.source, text: '继续核对结果' });
  const completed = wait(sent.hosted!, receipt.invocationId);
  data.gate.resolve('CROSS_TURN_RESULT');
  expect(await completed).toMatchObject({ status: 'succeeded', output: 'CROSS_TURN_RESULT' });
  expect(data.sent).toHaveLength(1);
  source.dispose();
});

it('发起回合结束后可以回读完整批次，其他来源无法读取结果', async () => {
  const data = await fixture();
  const receipt = await run(data.runtime, 'call_agents', { tasks: data.tasks }) as { batchId: string };
  data.gate.resolve('SAVED');
  expect(await wait(data.runtime, receipt.batchId)).toMatchObject({ status: 'succeeded' });
  data.abort.abort();
  const controller = new AbortController();
  const next = data.service.tools({ ...data.source, sessionKey: 'reopen' }, 'next', controller.signal);
  expect(await wait(next, receipt.batchId)).toMatchObject({ status: 'succeeded', results: [
    expect.objectContaining({ output: 'SAVED' }), expect.objectContaining({ output: 'SAVED' }),
  ] });
  const other = data.service.tools({ ...data.source, projectPath: '/different' }, 'other', controller.signal);
  await expect(wait(other, receipt.batchId)).rejects.toThrow('当前源会话');
});

it('源回合自然结束不能放行仍在校验模型的迟到任务', async () => {
  const data = await fixture();
  const models = Promise.withResolvers<void>();
  const queried = Promise.withResolvers<void>();
  data.agents.get('agy').listModels = async () => {
    queried.resolve();
    await models.promise;
    return [{ value: 'gemini-fixture', label: 'Fixture' }];
  };
  const pending = run(data.runtime, 'call_agent', task);
  await queried.promise;
  data.abort.abort(ORDINARY_TURN_COMPLETED);
  models.resolve();
  expect(await pending).toMatchObject({ status: 'cancelled' });
  expect(data.sent).toHaveLength(0);
});
