// 显式启用的真实 Claude 验收：提问只用图片回答，要求图片在同一回合内随答案到达并被识别。
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { expect, it } from 'vitest';
import type { TurnOutcome } from '../../../shared/collaboration.js';
import type { ChatSteerResult, ConversationRow, PermissionRequestEvent } from '../../../shared/types.js';
import { applyRowOps } from '../../../renderer/app/rows.js';
import type { AgentEvents } from '../types.js';
import { ClaudeAgent } from '../claude/claudeAgent.js';

const enabled = process.env.HCODE_NATIVE_ANSWER_IMAGES === '1';
const TIMEOUT_MS = 60_000;
const QUESTION = 'Which color?';
const PROMPT = `Call the AskUserQuestion tool exactly once with the question "${QUESTION}" and options "Red" and "Blue". The user may answer with an attached image instead of an option. After the answer, reply with only the English name of the dominant color in the attached image, or NOIMAGE if you received no image. Use no other tools.`;

/** 纯绿 PNG：不在选项里，答对只能来自图片。 */
function greenPng(size = 64): string {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]), head = Buffer.alloc(4), tail = Buffer.alloc(4);
    head.writeUInt32BE(data.length); tail.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, tail]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4); header.set([8, 2, 0, 0, 0], 8);
  const line = Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: size }, () => Buffer.from([0, 170, 0])))]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: size }, () => line)))), chunk('IEND', Buffer.alloc(0))]).toString('base64');
}

it.skipIf(!enabled)('真实 Claude 在同一回合收到答案和附图', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'hcode-native-answer-image-')));
  const sessionKey = randomUUID();
  let rows: ConversationRow[] = [];
  let delivery: Promise<ChatSteerResult> | undefined;
  let finish!: (outcome: TurnOutcome) => void;
  const completed = new Promise<TurnOutcome>(resolve => { finish = resolve; });
  const agent: ClaudeAgent = new ClaudeAgent({
    rows: (_key: string, ops: Parameters<typeof applyRowOps>[1]) => { rows = applyRowOps(rows, ops); },
    state: () => {}, commands: () => {}, permissionResolved: () => {}, indexChanged: () => {}, quotaStale: () => {},
    permission: (request: PermissionRequestEvent) => {
      if (request.toolName !== 'AskUserQuestion') throw new Error(`意外的审批：${request.toolName}`);
      const updatedInput = { ...request.input, answers: { [QUESTION]: '见附图' } };
      // 会话在发出事件后才登记待答项；界面隔着 IPC 必然晚于登记，这里同样延后作答。
      setImmediate(() => { delivery = agent.steer(sessionKey, { sessionKey, text: `「${QUESTION}」附图 1 张`, images: [{ data: greenPng(), mimeType: 'image/png' }],
        answer: { interactionId: request.interactionId, decision: { decision: 'allow', updatedInput } } }); });
    },
    turnOutcome: (outcome: TurnOutcome) => finish(outcome),
  } as unknown as AgentEvents, () => process.env as Record<string, string>, () => process.env.HCODE_CLAUDE_PATH ?? join(homedir(), '.local/bin/claude'));
  try {
    await agent.send({ agent: 'claude', sessionKey, projectPath: root, text: PROMPT, permissionMode: 'default', model: 'sonnet' });
    const outcome = await completed;
    expect(outcome.outcome, outcome.error).toBe('succeeded');
    await expect(delivery).resolves.toEqual({ delivered: true });
    expect(outcome.text.toLowerCase()).toContain('green');
    const users = rows.filter(row => row.kind === 'userInput');
    expect(users).toHaveLength(2);
    expect(users[1]).toMatchObject({ guided: true, turnId: users[0]!.turnId });
  } finally { agent.dispose(); await rm(root, { recursive: true, force: true }); }
}, TIMEOUT_MS);
