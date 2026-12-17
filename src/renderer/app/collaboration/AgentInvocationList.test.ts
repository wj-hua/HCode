// 通过静态渲染验证子会话主从面板的默认选中、历史折叠、续接轮次、并行批次及模型统计隔离。
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { AgentInvocation } from '@hcode/shared/agentInvocation';
vi.mock('../bridge', () => ({ hcode: { invoke: vi.fn(), on: vi.fn() } }));
vi.mock('@/components/ui/toast.js', () => ({ toast: vi.fn() }));
import { sessionViews } from '../store/sessionViewSync';
import { AgentInvocationList } from './AgentInvocationList';

function call(
  id: string,
  status: AgentInvocation['status'],
  createdAt: number,
  overrides: Partial<AgentInvocation> = {},
): AgentInvocation {
  return {
    id,
    status,
    createdAt,
    seq: 1,
    source: { agent: 'claude', sessionKey: 'source', projectPath: '/project', permissionMode: 'default' },
    sourceTurnId: `turn-${id}`,
    input: { agent: 'codex', mode: 'execute', prompt: `任务-${id}` },
    sessionKey: `worker-${id}`,
    ...(status === 'succeeded' ? { output: `结果-${id}` } : {}),
    ...overrides,
  };
}

const render = (calls: AgentInvocation[], requestedInvocationId?: string) =>
  renderToStaticMarkup(createElement(AgentInvocationList, { calls, requestedInvocationId }));

it('第二次调用时详情默认锁定当前运行调用，旧调用收在折叠历史且不铺开旧全文', () => {
  const html = render([call('second', 'running', 2), call('first', 'succeeded', 1)]);
  expect(html).toContain('任务-second');
  expect(html).not.toContain('结果-first');
  expect(html).toContain('历史子会话（1）');
  expect(html).toContain('收起列表');
});

it('全部结束后默认展示最新结果，更早记录归入折叠历史分组', () => {
  const html = render([call('third', 'succeeded', 3), call('second', 'failed', 2), call('first', 'succeeded', 1)]);
  expect(html).toContain('结果-third');
  expect(html).not.toContain('任务-second');
  expect(html).not.toContain('结果-first');
  expect(html).toContain('历史子会话（2）');
});

it('并行活动调用和等待停止确认的调用都在顶部进行中列表可见，且详情只聚焦单条', () => {
  const html = render([call('completed', 'succeeded', 4), call('review', 'running', 3), call('stopping', 'stopping', 2), call('first', 'succeeded', 1)]);
  expect(html).toContain('任务-review');
  expect(html).toContain('任务-stopping');
  expect(html).not.toContain('结果-completed');
  expect(html).toContain('历史子会话（2）');
  expect(html.match(/<article\b/gu)).toHaveLength(1);
});

it('单条调用直接进入详情区且不显示多余导航与历史入口；无记录时不渲染', () => {
  const onlyHtml = render([call('only', 'failed', 1)]);
  expect(onlyHtml).toContain('调用失败');
  expect(onlyHtml).not.toContain('历史子会话');
  expect(onlyHtml).not.toContain('收起列表');
  expect(render([])).toBe('');
});

it('同一子会话通过 continueInvocationId 续接时归并为单条会话，并在详情头提供轮次切换', () => {
  const first = call('turn-1', 'succeeded', 1, { input: { agent: 'codex', mode: 'execute', prompt: '第一轮分析' } });
  const second = call('turn-2', 'running', 2, {
    input: { agent: 'codex', mode: 'execute', prompt: '第二轮实现', continueInvocationId: 'turn-1' },
  });
  const html = render([second, first]);
  expect(html).toContain('第 1 轮');
  expect(html).toContain('第 2 轮 · 进行中');
  expect(html).not.toContain('历史子会话');
});

it('传入 requestedInvocationId 时直接定位并展示指定历史子会话的结果', () => {
  const html = render([call('latest', 'running', 2), call('target', 'succeeded', 1)], 'target');
  expect(html).toContain('data-invocation-id="target"');
  expect(html).toContain('结果-target');
});

it.each(['running', 'succeeded'] as const)('同批另一项 %s 时，并行批次两项都留在当前列表展示任务键并可定位各自详情', status => {
  const first = call('ui', 'succeeded', 1, { writeScope: { batchId: 'batch', taskKey: 'ui', allowedPaths: ['ui.txt'] } });
  const second = call('business', status, 2, { writeScope: { batchId: 'batch', taskKey: 'business', allowedPaths: ['business.txt'] } });
  const html = render([second, first, call('older', 'succeeded', 0)]);
  expect(html).toContain('并行批次 · 2 项任务');
  expect(html).toContain('ui：任务-ui');
  expect(html).toContain('business：任务-business');
  expect(html).not.toContain('结果-older');
  expect(html).toContain('历史子会话（1）');

  const focusedFirst = render([second, first, call('older', 'succeeded', 0)], 'ui');
  expect(focusedFirst).toContain('结果-ui');
});

it('子会话没有指定模型、首轮尚无统计时也保留圆环，不能借用主模型', () => {
  const child = call('first', 'running', 1);
  child.source.model = 'parent-only';
  const html = render([child]);
  expect(html).toContain('等待模型信息');
  expect(html).toContain('aria-label="上下文容量，输出速度"');
  expect(html).not.toContain('parent-only');
});

it('同批已结束的子会话分别选中时独立显示各自的模型和上下文', () => {
  const calls = [25, 80].map(percent => {
    const child = call(String(percent), 'succeeded', percent);
    child.input.model = 'model-' + percent;
    child.usage = { contextUsedTokens: percent, contextWindowTokens: 100 };
    child.writeScope = { batchId: 'batch', taskKey: String(percent), allowedPaths: ['file'] };
    return child;
  });
  const firstView = render(calls, '25');
  expect(firstView).toContain('model-25');
  expect(firstView).toContain('上下文容量 25%');

  const secondView = render(calls, '80');
  expect(secondView).toContain('model-80');
  expect(secondView).toContain('上下文容量 80%');
});

it('稍后打开面板使用子会话上报的实际模型和累计吞吐，续接同一原生会话不覆盖之前的调用', () => {
  const child = call('live', 'succeeded', 1);
  child.input.model = 'default-model';
  const event = {
    agent: child.input.agent,
    projectPath: child.source.projectPath,
    permissionMode: 'default',
    sessionKey: child.sessionKey,
    sessionId: 'native-live',
    state: 'idle' as const,
  };
  const nextKey = 'next-execution';
  const notify = vi.fn();
  const unsubscribe = sessionViews.subscribeState(child.sessionKey, notify);
  try {
    sessionViews.captureState({
      ...event,
      model: 'reported-model',
      usage: {
        contextUsedTokens: 458,
        contextWindowTokens: 1000,
        outputTokensPerSecond: 30,
        sessionStatistics: {
          turns: 2,
          inputTokens: 120,
          outputTokens: 164,
          usageTurns: 2,
          responseMs: 2000,
          responseTurns: 2,
          toolCalls: 1,
          toolMs: 1000,
          incompleteTools: 0,
          ttftMs: 120,
          ttftTurns: 2,
          activeTurnTokens: 134,
          activeTurnMs: 1000,
          responseTokens: 30,
          responseSpeedMs: 1000,
        },
      },
    });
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
