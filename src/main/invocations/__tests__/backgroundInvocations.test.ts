// 从普通会话的宿主工具入口验证委派与插话交错，仅替换 CLI 传输。
import { afterEach, expect, it, vi } from 'vitest';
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
  await expect(run(data.runtime, 'call_agent', task)).rejects.toThrow('project_write_busy');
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
