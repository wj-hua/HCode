// 通过实际列表的可读内容验证重复调用；历史交互另外通过浏览器用户路径验收。
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { AgentInvocation } from '@hcode/shared/agentInvocation';
vi.mock('../bridge', () => ({ hcode: { invoke: vi.fn(), on: vi.fn() } }));
vi.mock('@/components/ui/toast.js', () => ({ toast: vi.fn() }));
import { sessionViews } from '../store/sessionViewSync';
import { AgentInvocationList } from './AgentInvocationList';

function call(id: string, status: AgentInvocation['status'], createdAt: number): AgentInvocation {
  return { id, status, createdAt, seq: 1, source: { agent: 'claude', sessionKey: 'source', projectPath: '/project', permissionMode: 'default' }, sourceTurnId: `turn-${id}`, input: { agent: 'codex', mode: 'execute', prompt: `任务-${id}` }, sessionKey: `worker-${id}`, ...(status === 'succeeded' ? { output: `结果-${id}` } : {}) };
}
const render = (calls: AgentInvocation[]) => renderToStaticMarkup(createElement(AgentInvocationList, { calls }));

it('第二次调用时只默认展示当前调用，旧结果保留在折叠历史入口', () => {
  const html = render([call('second', 'running', 2), call('first', 'succeeded', 1)]);
  expect(html).toContain('任务-second');
  expect(html).not.toContain('结果-first');
  expect(html).toContain('历史调用（1）');
});
it('全部结束后展示最新结果，更早的失败记录也归入历史', () => {
  const html = render([call('third', 'succeeded', 3), call('second', 'failed', 2), call('first', 'succeeded', 1)]);
  expect(html).toContain('结果-third');
  expect(html).not.toContain('任务-second');
  expect(html).not.toContain('结果-first');
  expect(html).toContain('历史调用（2）');
});
it('并行活动调用和等待停止确认的调用全部保持可见', () => {
  const html = render([call('completed', 'succeeded', 4), call('review', 'running', 3), call('stopping', 'stopping', 2), call('first', 'succeeded', 1)]);
  expect(html).toContain('任务-review');
  expect(html).toContain('任务-stopping');
  expect(html).not.toContain('结果-completed');
  expect(html).toContain('历史调用（2）');
});
it('单条调用直接展示，没有历史入口；无记录时不展示空列表', () => {
  expect(render([call('only', 'failed', 1)])).toContain('调用失败');
  expect(render([call('only', 'failed', 1)])).not.toContain('历史调用');
  expect(render([])).toBe('');
});

it.each(['running', 'succeeded'] as const)('同批另一项 %s 时，已完成任务仍留在当前列表展示文件范围', status => {
  const first = { ...call('ui', 'succeeded', 1), writeScope: { batchId: 'batch', taskKey: 'ui', allowedPaths: ['ui.txt'] } };
  const second = { ...call('business', status, 2), writeScope: { batchId: 'batch', taskKey: 'business', allowedPaths: ['business.txt'] } };
  const html = render([second, first, call('older', 'succeeded', 0)]);
  expect(html).toContain('结果-ui');
  expect(html).toContain('并行任务：');
  expect(html).toContain('ui.txt'); expect(html).toContain('business.txt');
  expect(html).not.toContain('结果-older');
  expect(html).toContain('历史调用（1）');
});

it('子会话没有指定模型、首轮尚无统计时也保留圆环，不能借用主模型', () => {
  const child = call('first', 'running', 1);
  child.source.model = 'parent-only';
  const html = render([child]);
  expect(html).toContain('等待模型信息');
  expect(html).toContain('aria-label="上下文容量，输出速度"');
  expect(html).not.toContain('parent-only');
});

it('同批已结束的子会话独立显示各自的模型和上下文，即使原生记录已折叠', () => {
  const calls = [25, 80].map(percent => {
    const child = call(String(percent), 'succeeded', percent);
    child.input.model = 'model-' + percent;
    child.usage = { contextUsedTokens: percent, contextWindowTokens: 100 };
    child.writeScope = { batchId: 'batch', taskKey: String(percent), allowedPaths: ['file'] };
    return child;
  });
  const cards = render(calls).split('</article>');
  expect(cards[0]).toContain('model-25');
  expect(cards[0]).toContain('上下文容量 25%');
  expect(cards[1]).toContain('model-80');
  expect(cards[1]).toContain('上下文容量 80%');
});

it('稍后打开面板使用子会话上报的实际模型和累计吞吐，续接同一原生会话不覆盖之前的调用', () => {
  const child = call('live', 'succeeded', 1);
  child.input.model = 'default-model';
  const event = { agent: child.input.agent, projectPath: child.source.projectPath, permissionMode: 'default',
    sessionKey: child.sessionKey, sessionId: 'native-live', state: 'idle' as const };
  const nextKey = 'next-execution';
  const notify = vi.fn();
  const unsubscribe = sessionViews.subscribeState(child.sessionKey, notify);
  try {
    sessionViews.captureState({ ...event, model: 'reported-model', usage: {
      contextUsedTokens: 458, contextWindowTokens: 1000, outputTokensPerSecond: 30,
      sessionStatistics: { turns: 2, inputTokens: 120, outputTokens: 164, usageTurns: 2,
        responseMs: 2000, responseTurns: 2, toolCalls: 1, toolMs: 1000, incompleteTools: 0,
        ttftMs: 120, ttftTurns: 2, activeTurnTokens: 134, activeTurnMs: 1000,
        responseTokens: 30, responseSpeedMs: 1000 },
    } });
    sessionViews.captureState({ ...event, sessionKey: nextKey, state: 'running', model: 'next-model' });
    expect(notify).toHaveBeenCalledTimes(1);
    const html = render([child]);
    expect(html).toContain('reported-model');
    expect(html).not.toContain('next-model');
    expect(html).toContain('上下文容量 45.8%，输出速度 82 tok/s');
  } finally {
    unsubscribe();
    sessionViews.forget(child.sessionKey);
    sessionViews.forget(nextKey);
  }
  expect(notify).toHaveBeenCalledTimes(1);
});
