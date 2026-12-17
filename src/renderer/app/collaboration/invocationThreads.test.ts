// 验证子会话续接归组、摘要提取、历史分区与主会话 MCP 调用匹配纯规则。
import { describe, expect, it } from 'vitest';
import type { AgentInvocation } from '@hcode/shared/agentInvocation';
import {
  groupInvocationThreads,
  isHcodeAgentInvocationTool,
  matchToolCallToInvocation,
  partitionThreads,
  summarizeInvocation,
} from './invocationThreads';

function makeCall(
  id: string,
  status: AgentInvocation['status'],
  createdAt: number,
  overrides: Partial<AgentInvocation> = {},
): AgentInvocation {
  return {
    id,
    seq: 1,
    createdAt,
    status,
    source: { agent: 'claude', sessionKey: 'source', projectPath: '/project', permissionMode: 'default' },
    sourceTurnId: `turn-${id}`,
    input: { agent: 'codex', mode: 'execute', prompt: `任务-${id}` },
    sessionKey: `worker-${id}`,
    ...overrides,
  };
}

describe('summarizeInvocation', () => {
  it('清洗首行 Markdown 符号并拼接并行 taskKey', () => {
    const plain = makeCall('a', 'succeeded', 1, {
      input: { agent: 'codex', mode: 'execute', prompt: '\n##  核对阈值集中与风格整理\n其余细节' },
    });
    expect(summarizeInvocation(plain)).toBe('核对阈值集中与风格整理');

    const parallel = makeCall('b', 'succeeded', 2, {
      input: { agent: 'agy', mode: 'execute', prompt: '补齐确认弹窗组件' },
      writeScope: { batchId: 'b1', taskKey: 'overwrite-dialog', allowedPaths: ['a.vue'] },
    });
    expect(summarizeInvocation(parallel)).toBe('overwrite-dialog：补齐确认弹窗组件');
  });
});

describe('groupInvocationThreads & partitionThreads', () => {
  it('按 continueInvocationId 将同一子会话的多轮续接合并，并按时间正序排列轮次', () => {
    const r1 = makeCall('c1', 'succeeded', 100);
    const r2 = makeCall('c2', 'succeeded', 200, { input: { agent: 'codex', mode: 'execute', prompt: '第二轮', continueInvocationId: 'c1' } });
    const r3 = makeCall('c3', 'running', 300, { input: { agent: 'codex', mode: 'execute', prompt: '第三轮', continueInvocationId: 'c2' } });
    const other = makeCall('other', 'succeeded', 250, { input: { agent: 'agy', mode: 'execute', prompt: '独立任务' } });

    const threads = groupInvocationThreads([r3, other, r2, r1]);
    expect(threads).toHaveLength(2);
    expect(threads[0]!.id).toBe('c1');
    expect(threads[0]!.active).toBe(true);
    expect(threads[0]!.turns.map(turn => turn.id)).toEqual(['c1', 'c2', 'c3']);
    expect(threads[1]!.id).toBe('other');

    const part = partitionThreads(threads);
    expect(part.hasActive).toBe(true);
    expect(part.current.map(item => item.id)).toEqual(['c1']);
    expect(part.history.map(item => item.id)).toEqual(['other']);
  });

  it('并行批次中的兄弟任务不合并为同一线程，且同批整体保留在当前区', () => {
    const ui = makeCall('ui', 'succeeded', 100, {
      nativeSessionId: 'shared-should-not-merge',
      writeScope: { batchId: 'batch-1', taskKey: 'ui', allowedPaths: ['ui.ts'] },
    });
    const api = makeCall('api', 'running', 200, {
      nativeSessionId: 'shared-should-not-merge',
      writeScope: { batchId: 'batch-1', taskKey: 'api', allowedPaths: ['api.ts'] },
    });
    const old = makeCall('old', 'succeeded', 50);

    const threads = groupInvocationThreads([api, ui, old]);
    expect(threads).toHaveLength(3);
    const part = partitionThreads(threads);
    expect(part.current.map(item => item.id)).toEqual(['api', 'ui']);
    expect(part.history.map(item => item.id)).toEqual(['old']);
  });
});

describe('matchToolCallToInvocation', () => {
  it('识别各 CLI 的 call_agent / call_agents 工具名', () => {
    expect(isHcodeAgentInvocationTool('mcp__hcode__call_agent')).toBe(true);
    expect(isHcodeAgentInvocationTool('hcode_call_agent')).toBe(true);
    expect(isHcodeAgentInvocationTool('mcp_hcode_call_agents')).toBe(true);
    expect(isHcodeAgentInvocationTool('mcp__hcode__list_agent_targets')).toBe(false);
    expect(isHcodeAgentInvocationTool('Bash')).toBe(false);
  });

  it('优先按输出 ToolCallRow.output.text JSON 中的 invocationId 精确匹配', () => {
    const first = makeCall('inv-1', 'succeeded', 100);
    const second = makeCall('inv-2', 'succeeded', 200);
    const matched = matchToolCallToInvocation(
      {
        toolName: 'mcp__hcode__call_agent',
        input: { agent: 'codex', mode: 'execute', prompt: '任务-inv-1' },
        output: { text: JSON.stringify({ invocationId: 'inv-2', status: 'succeeded' }) },
      },
      [first, second],
    );
    expect(matched?.id).toBe('inv-2');
  });

  it('运行中尚无输出时按 input 或 inputText 匹配活动调用，且支持 call_agents 并行任务匹配', () => {
    const running = makeCall('inv-run', 'running', 300, {
      input: { agent: 'codex', mode: 'execute', prompt: '核对拆提交', continueInvocationId: 'inv-prev' },
    });
    const matchedSingle = matchToolCallToInvocation(
      {
        toolName: 'mcp__hcode__call_agent',
        input: undefined,
        inputText: JSON.stringify({ agent: 'codex', mode: 'execute', prompt: '核对拆提交', continueInvocationId: 'inv-prev' }),
        output: undefined,
      },
      [running],
    );
    expect(matchedSingle?.id).toBe('inv-run');

    const parallel = makeCall('inv-p1', 'running', 400, {
      input: { agent: 'agy', mode: 'execute', prompt: '写确认弹窗' },
      writeScope: { batchId: 'b-9', taskKey: 'dialog', allowedPaths: ['dialog.vue'] },
    });
    const matchedParallel = matchToolCallToInvocation(
      {
        toolName: 'mcp__hcode__call_agents',
        input: { tasks: [{ taskKey: 'dialog', agent: 'agy', prompt: '写确认弹窗', allowedPaths: ['dialog.vue'] }] },
        output: undefined,
      },
      [running, parallel],
    );
    expect(matchedParallel?.id).toBe('inv-p1');
  });
});
