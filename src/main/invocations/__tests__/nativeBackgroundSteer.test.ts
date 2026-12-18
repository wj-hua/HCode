// 真 Claude CLI + SDK + MCP。模型 SSE 只在本机回放，子任务停在可控的传输边界，验证插话先于子任务完成。
import { randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { expect, it, vi } from 'vitest';
import type { TurnOutcome } from '../../../shared/collaboration.js';
import { ClaudeSession } from '../../agents/claude/claudeSession.js';
import { parallelInvocationFixture } from './parallelInvocationFixture.js';

const executable = process.env.HCODE_TEST_CLAUDE_PATH;
const steerText = 'STEER_WHILE_CHILD_RUNNING';
const childText = 'CHILD_FINISHED_AFTER_STEER';

/** 用最小流式事件驱动原生 CLI，主会话必须先拿到 running，再收到插话，最后才可读取子任务结果。 */
function reply(response: ServerResponse, tool?: { name: string; input: Record<string, unknown> }) {
  const emit = (type: string, payload: Record<string, unknown>) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`);
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  emit('message_start', { message: { type: 'message', role: 'assistant', id: 'msg_' + randomUUID(), model: 'claude-sonnet-4-6',
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
  const block = tool ? { type: 'tool_use', id: 'toolu_' + randomUUID(), name: 'mcp__hcode__' + tool.name, input: {} } : { type: 'text', text: '' };
  emit('content_block_start', { index: 0, content_block: block });
  emit('content_block_delta', { index: 0, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) } : { type: 'text_delta', text: 'DONE' } });
  emit('content_block_stop', { index: 0 });
  emit('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } });
  emit('message_stop', {});
  response.end();
}

it.skipIf(!executable)('真实 Claude 在 await_agent_result 期间插话，同一回合续等原任务', async () => {
  const data = await parallelInvocationFixture();
  const gate = Promise.withResolvers<string>();
  data.handle(async () => gate.promise);
  const results: TurnOutcome[] = [];
  let receivedSteer = false;
  let receivedResult = false;
  let waits = 0;
  const server = createServer(async (request, response) => {
    if (!request.url?.startsWith('/v1/messages')) return response.writeHead(404).end();
    let body = '';
    for await (const chunk of request) body += chunk;
    const messages = JSON.stringify(JSON.parse(body).messages);
    if (!messages.includes('START_BACKGROUND_TEST')) return reply(response);
    const id = data.updates[0]?.id;
    if (!id) return reply(response, { name: 'call_agent', input: { agent: 'agy', model: 'gemini-fixture', mode: 'execute', prompt: 'test' } });
    receivedSteer ||= messages.includes(steerText) && messages.includes('steered') && data.updates.at(-1)?.status === 'running';
    receivedResult ||= messages.includes(childText);
    if (messages.includes(id) && !receivedResult && waits < 2) return reply(response, { name: 'await_agent_result', input: { id } });
    reply(response);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('未取得本地测试端口');
  const session = new ClaudeSession({
    claudePath: executable!, env: {
      HOME: data.root, PATH: '/usr/bin:/bin', CLAUDE_CONFIG_DIR: data.root,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, ANTHROPIC_API_KEY: randomUUID(),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', ENABLE_TOOL_SEARCH: 'false',
    },
    emitRows: () => {}, emitState: () => {}, emitPermission: () => {}, emitPermissionResolved: () => {},
    onSessionId: () => {}, onCommandsChanged: () => {}, onQuotaChanged: () => {}, emitTurnOutcome: event => results.push(event),
  }, { key: data.source.sessionKey, projectPath: data.project, permissionMode: 'default', model: 'claude-sonnet-4-6' });
  try {
    const waiting = data.runtime.tools!.find(tool => tool.name === 'await_agent_result')!;
    const execute = waiting.execute;
    waiting.execute = async input => { waits++; return execute(input); };
    await session.configureHosted(data.runtime);
    session.send('START_BACKGROUND_TEST');
    await vi.waitFor(() => expect(waits, JSON.stringify(results)).toBe(1), { timeout: 12_000 });
    await expect(session.steer(steerText)).resolves.toEqual({ delivered: true });
    await vi.waitFor(() => expect(waits, JSON.stringify(results)).toBe(2), { timeout: 5_000 });
    expect(receivedSteer).toBe(true);
    expect(data.sent).toHaveLength(1);
    gate.resolve(childText);
    await vi.waitFor(() => expect(results).toHaveLength(1), { timeout: 5_000 });
    expect(receivedResult).toBe(true);
    expect(results[0]?.outcome).toBe('succeeded');
  } finally {
    gate.resolve(childText);
    session.close();
    server.closeAllConnections();
    server.close();
    await data.cleanup();
  }
}, 30_000);
