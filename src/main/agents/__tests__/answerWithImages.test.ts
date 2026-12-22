// 提问附图的提交顺序：图片先入队、答案后提交。会话用只记录顺序的替身，投递时机按两个 CLI 的真实差异模拟。
import { expect, it } from 'vitest';
import type { AgentEvents } from '../types.js';
import type { ChatSteerResult } from '../../../shared/types.js';
import { ClaudeAgent } from '../claude/claudeAgent.js';
import { CodexAgent } from '../codex/codexAgent.js';

const events = { rows: () => {}, state: () => {}, commands: () => {}, permission: () => {}, permissionResolved: () => {}, indexChanged: () => {}, quotaStale: () => {} } as unknown as AgentEvents;
const params = { sessionKey: 'key', text: '附图', images: [{ data: 'aW1n', mimeType: 'image/png' }], answer: { interactionId: 'ask', decision: { decision: 'allow' as const } } };

function attach(agent: ClaudeAgent | CodexAgent, session: object) {
  (agent as unknown as { sessions: Map<string, object> }).sessions.set('key', session);
}

it('Claude 在图片入队后立即作答，不等待依赖作答的投递回显', async () => {
  const order: string[] = [];
  let deliver!: (result: ChatSteerResult) => void;
  const agent = new ClaudeAgent(events, () => ({}), () => '');
  attach(agent, {
    steer: () => { order.push('image'); return new Promise<ChatSteerResult>(resolve => { deliver = resolve; }); },
    // 真实 CLI 要等提问结束才消费插话
    respondPermission: (id: string) => { order.push(`answer:${id}`); deliver({ delivered: true }); },
  });
  await expect(agent.steer('key', params)).resolves.toEqual({ delivered: true });
  expect(order).toEqual(['image', 'answer:ask']);
});

it('Codex 确认图片入队后才作答；图片被拒时答案仍然送达', async () => {
  for (const result of [{ delivered: true }, { delivered: false, reason: '回合已结束' }] as ChatSteerResult[]) {
    const order: string[] = [];
    const agent = new CodexAgent(events, () => ({}), () => '', 'test');
    attach(agent, {
      steer: async () => { await Promise.resolve(); order.push('image'); return result; },
      respondPermission: (id: string) => { order.push(`answer:${id}`); },
    });
    await expect(agent.steer('key', params)).resolves.toEqual(result);
    expect(order).toEqual(['image', 'answer:ask']);
  }
});
