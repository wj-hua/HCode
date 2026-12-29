// 从普通委派工具一直验证到原生发送入口，使用受控 Provider 验证权限、续接和审批归属。
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { callAndWait } from './awaitInvocation.js';
import { parallelInvocationFixture } from './parallelInvocationFixture.js';
import { assertToolCatalog } from '../../agents/codex/toolCatalog.js';
import { codexResearchTools } from '../../agents/codex/researchTools.js';

let data: Awaited<ReturnType<typeof parallelInvocationFixture>>;
beforeEach(async () => { data = await parallelInvocationFixture(); });
afterEach(async () => { await data.cleanup(); });

const targets = ['claude', 'codex', 'agy'] as const;
const review = { mode: 'execute', prompt: '只审核已有截图，禁止修改文件' };

it.each([
  ['api', 'workspace-write', 'default', 'untrusted', 'default'],
  ['api', 'full-access', 'bypassPermissions', 'full-access', 'bypass'],
  ['dsh', 'harness', 'default', 'untrusted', 'default'],
  ['dsh', 'harness-full', 'default', 'untrusted', 'default'],
  ['claude', 'default', 'default', 'untrusted', 'default'],
  ['claude', 'acceptEdits', 'acceptEdits', 'untrusted', 'accept-edits'],
  ['claude', 'bypassPermissions', 'bypassPermissions', 'full-access', 'bypass'],
  ['codex', 'untrusted', 'default', 'untrusted', 'default'],
  ['codex', 'on-request', 'acceptEdits', 'on-request', 'accept-edits'],
  ['codex', 'full-access', 'bypassPermissions', 'full-access', 'bypass'],
  ['agy', 'default', 'default', 'untrusted', 'default'],
  ['agy', 'accept-edits', 'acceptEdits', 'untrusted', 'accept-edits'],
  ['agy', 'bypass', 'bypassPermissions', 'full-access', 'bypass'],
] as const)('普通委派由 %s 的 %s 决定各目标审批方式', async (agent, permissionMode, ...expected) => {
  const runtime = data.service.tools({ ...data.source, agent, permissionMode }, 'review', data.abort.signal);
  const discovery = await runtime.tools!.find(tool => tool.name === 'list_agent_targets')!.execute({});
  for (const target of targets) {
    expect(await callAndWait(runtime, { ...review, agent: target })).toMatchObject({ status: 'succeeded' });
  }
  expect(data.sent.map(sent => sent.permissionMode)).toEqual(expected);
  expect(data.sent.every(sent => !sent.research && sent.text === review.prompt)).toBe(true);
  expect(discovery).toMatchObject([
    ...expected.map(inheritedPermissionMode => ({ inheritedPermissionMode, canExecute: true })),
    {agent:'dsh',canExecute:expected[1]==='full-access',canReadOnly:false,canExecuteScopedParallel:false},
    {agent:'api',canExecute:true,canReadOnly:false,canExecuteScopedParallel:false},
  ]);
});

it.each([['api', 'read-only'], ['claude', 'plan'], ['codex', 'read-only']] as const)('%s 的 %s 只允许受限委派，能力查询与准入一致', async (agent, permissionMode) => {
  const runtime = data.service.tools({ ...data.source, agent, permissionMode }, 'limited', data.abort.signal);
  const discovery = await runtime.tools!.find(tool => tool.name === 'list_agent_targets')!.execute({});
  expect(discovery).toMatchObject([...targets, 'dsh', 'api'].map(agent => ({ agent, canExecute: false, canExecuteParallel: false, canExecuteScopedParallel: false })));
  await expect(callAndWait(runtime, { ...review, agent: 'claude' })).rejects.toThrow('计划模式');
  if (agent === 'api') expect(runtime.tools!.some(tool => tool.name === 'call_agents')).toBe(false);
  else await expect(callAndWait(runtime, { tasks: data.tasks }, 'call_agents')).rejects.toThrow('计划模式');
  await callAndWait(runtime, { ...review, mode: 'read-only', agent: 'claude' });
  expect(data.sent).toHaveLength(1);
  expect(data.sent[0]?.research?.root).toBe(data.project);
});

it('拒绝来源与权限不匹配的请求，不能借另一家 CLI 的权限名完全放行', async () => {
  const runtime = data.service.tools({ ...data.source, permissionMode: 'full-access' }, 'bad', data.abort.signal);
  await expect(callAndWait(runtime, { ...review, agent: 'codex' })).rejects.toThrow('权限');
  expect(data.sent).toHaveLength(0);
});

it('续接等待记录期间主会话收紧权限，以派发时权限为准', async () => {
  const first = await callAndWait(data.runtime, { ...review, agent: 'codex' }) as { invocationId: string };
  const resumed = callAndWait(data.runtime, { ...review, agent: 'codex', continueInvocationId: first.invocationId });
  data.source.permissionMode = 'default';
  expect(await resumed).toMatchObject({ status: 'succeeded' });
  expect(data.sent[1]).toMatchObject({ permissionMode: 'untrusted', resumeSessionId: data.updates[1]?.nativeSessionId });
});

it('当前普通审核不依赖受限协议，严格只读未验证时不自动放行', async () => {
  data.agents.get('agy').getStatus = async () => ({ kind: 'agy', found: true, version: '1.6.1' });
  expect(data.runtime.instructions).toContain('普通审核');
  expect(data.runtime.instructions).toContain('禁止修改');
  expect(data.runtime.tools!.find(tool => tool.name === 'call_agent')!.description).toContain('继承');
  expect(await callAndWait(data.runtime, { ...review, agent: 'agy' })).toMatchObject({ status: 'succeeded' });
  expect(await callAndWait(data.runtime, { ...review, agent: 'agy', mode: 'read-only' })).toMatchObject({ status: 'failed' });
  expect(data.sent).toHaveLength(1);
  expect(data.sent[0]?.research).toBeUndefined();
});

it.each([true, false])('兼容旧 Codex 工具描述但仍拒绝未知描述及参数变更（后台 %s）', background => {
  const tools = data.service.tools({ ...data.source, agent: 'codex', permissionMode: 'untrusted' }, 'old', data.abort.signal);
  const runtime = background ? tools : tools.legacyCodex!;
  const catalog = codexResearchTools(runtime);
  const tool = catalog.find(entry => entry.name === 'hcode_call_agent')!;
  tool.description = background
    ? '后台委派给 Claude、Codex 或 agy/Gemini。先查询 list_agent_targets，提供完整 prompt，read-only 用于审核，execute 用于已授权实现。返回 running 后用 await_agent_result 传入 id=invocationId，等待实际结果。'
    : '直接调用 Claude、Codex 或 agy/Gemini。先用 list_agent_targets 查询模型与限制；提供完整 prompt，read-only 用于审核，execute 用于已授权实现。等待真实结束后返回 status/output/error，不自动规划、换人或互审。';
  expect(() => assertToolCatalog(catalog, runtime)).not.toThrow();
  const oldDescription = tool.description;
  tool.description += '未验证的描述';
  expect(() => assertToolCatalog(catalog, runtime)).toThrow('缺少匹配工具');
  tool.description = oldDescription;
  tool.inputSchema = { ...tool.inputSchema, required: ['unknown'] };
  expect(() => assertToolCatalog(catalog, runtime)).toThrow('缺少匹配工具');
});

it('审批只有活动子调用能关联主会话，不能带出提示词、附件或其他源数据', async () => {
  const hold = Promise.withResolvers<string>();
  data.handle(() => hold.promise);
  const result = callAndWait(data.runtime, { ...review, agent: 'agy' });
  try {
    await vi.waitFor(() => expect(data.sent).toHaveLength(1));
    expect(data.service.locksPermission(data.source.sessionKey)).toBe(true);
    expect(data.service.locksPermission(data.sent[0]!.sessionKey)).toBe(true);
    expect(data.service.locksPermission('other')).toBe(false);
    expect(data.service.permissionDelegation(data.source.sessionKey)).toBeUndefined();
    const { agent, sessionKey, resumeSessionId, projectPath } = data.source;
    expect(data.service.permissionDelegation(data.sent[0]!.sessionKey)).toEqual({
      agent: 'agy', source: { agent, sessionKey, resumeSessionId, projectPath },
    });
  } finally {
    hold.resolve('完成');
    await result;
  }
  expect(data.service.locksPermission(data.source.sessionKey)).toBe(false);
  expect(data.service.locksPermission(data.sent[0]!.sessionKey)).toBe(false);
  expect(data.service.permissionDelegation(data.sent[0]!.sessionKey)).toBeUndefined();
});

it('子会话按当前目标默认权限和主会话授权执行，续接重新收紧权限', async () => {
  const defaults = { api: 'full-access', dsh: 'harness-full' };
  const fixture = await parallelInvocationFixture(defaults);
  try {
    const harness = fixture.service.tools({ ...fixture.source, agent: 'dsh', permissionMode: 'harness-full' }, 'turn', fixture.abort.signal);
    const targets = await harness.tools!.find(tool => tool.name === 'list_agent_targets')!.execute({});
    expect(targets).toContainEqual(expect.objectContaining({ agent: 'api', inheritedPermissionMode: 'workspace-write' }));
    const first = await callAndWait(harness, { ...review, agent: 'api' }) as { invocationId: string };
    defaults.api = 'read-only';
    await callAndWait(harness, { ...review, agent: 'api', continueInvocationId: first.invocationId });
    const api = fixture.service.tools({ ...fixture.source, agent: 'api', permissionMode: 'full-access' }, 'next', fixture.abort.signal);
    await callAndWait(api, { ...review, agent: 'dsh' });
    defaults.api = 'full-access';
    await callAndWait(fixture.runtime, { ...review, agent: 'api' });
    expect(fixture.sent.map(input => input.permissionMode)).toEqual(['workspace-write', 'read-only', 'harness-full', 'full-access']);
    expect(fixture.sent[1]?.resumeSessionId).toBeTruthy();
    expect(fixture.sent.every(input => !input.hosted)).toBe(true);
  } finally { await fixture.cleanup(); }
});
