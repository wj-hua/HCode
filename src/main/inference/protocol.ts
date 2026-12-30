// Node CLI 和桌面主进程共用的 v1 契约。保持可由 Node 24 直接加载，不依赖 Electron。
import { z } from "zod";

export const FRAME_BYTES = 64 * 1024;
// macOS 的 sockaddr_un.sun_path 有 104 字节，末尾需保留空字符。
export const SOCKET_PATH_BYTES = 103;
export const DEADLINE_MS = 60_000;
const version = z.literal(1);
const profile = z.literal("gworkloop");
const purpose = z.literal("classify");
const revision = z.string().min(1).max(128);
export const model = z.string().regex(/^[\w./:+@~-]{1,180}$/);
const count = z.int().nonnegative();
const evidenceId = z.string().regex(/^m(?:[1-9]|1[0-9]|20)$/);
const evidence = z.array(z.strictObject({
  id: evidenceId,
  text: z.string().refine(text => text.trim().length > 0 && text.isWellFormed() && [...text].length <= 2000),
})).min(1).max(20).refine(items => new Set(items.map(item => item.id)).size === items.length &&
  items.reduce((total, item) => total + [...item.text].length, 0) <= 12000);

// 只接收同事项成功批次的有限结论。前文不能包含原文、标识、证据引用或调用方自定义指令。
const category = z.enum(["bug", "notice", "other"]);
const contextSchema = z.strictObject({
  analyzedCount: z.int().positive(), issue: z.boolean(), important: z.boolean(),
  last: z.strictObject({ category, needsReply: z.boolean(), candidate: z.boolean() }),
});

const envelope = { version, requestId: z.uuid(), purpose, maxOutputTokens: z.literal(256) };
const content = { context: contextSchema.optional(), evidence };
const itemId = z.enum(["i1", "i2", "i3"]);
// 整个请求共用单批上限和证据编号空间。固定位置编号不允许携带外部事项标识。
const batchItems = z.array(z.strictObject({ id: itemId, ...content })).min(2).max(3).refine(items =>
  items.every((item, index) => item.id === "i" + (index + 1)) &&
  evidence.safeParse(items.flatMap(item => item.evidence)).success);
export const probeSchema = z.discriminatedUnion("schema", [
  z.strictObject({ ...envelope, schema: z.literal("triage-probe.v1"), ...content }),
  z.strictObject({ ...envelope, schema: z.literal("triage-batch.v1"), items: batchItems }),
]);
export type Probe = z.infer<typeof probeSchema>;

const token = z.string();
export const requestSchema = z.union([
  z.strictObject({ version, op: z.enum(["status", "models"]), token, contextVersion: version.optional(), batchVersion: version.optional() }),
  z.strictObject({ version, op: z.literal("run"), token, profile, revision, request: probeSchema, usageDetails: z.literal(true).optional() }),
]);

const errorCode = z.enum(["unauthorized", "invalid_request", "budget", "duplicate", "unavailable",
  "invalid_response", "timeout", "cancelled", "busy"]);
export const failureSchema = z.strictObject({ ok: z.literal(false), version, code: errorCode });
export function failure(code: z.infer<typeof errorCode>) {
  return { ok: false, version: 1, code } as const;
}
export const statusSchema = z.strictObject({
  ok: z.literal(true), version, profile, revision, model, purpose, remaining: count.nullable(), contextVersion: version.optional(), batchVersion: version.optional(),
});
const totalsSchema = z.strictObject({ input: count, output: count });
/** 缓存读写均为输入的子集。渠道未报告时省略，不能用 0 代替未知。 */
export const usageSchema = totalsSchema.extend({
  cachedInput: count.optional(), cacheWrite: count.optional(),
}).refine(value => (value.cachedInput ?? 0) + (value.cacheWrite ?? 0) <= value.input);

const suggestion = z.strictObject({
  category, needsReply: z.boolean(), candidate: z.boolean(), evidenceIds: z.array(evidenceId).min(1).max(20),
});

/** 只允许本事项输入的非空有序子序列，短 ID 的数值顺序不一定是消息顺序。 */
function validReferences(rows: z.infer<typeof evidence>, references: string[]) {
  let previous = -1;
  for (const id of references) {
    const position = rows.findIndex(row => row.id === id);
    if (position <= previous) return false;
    previous = position;
  }
  return true;
}

/** 缺项、错位或串项时整批拒绝，不能把错误结果按下标分给其他事项。 */
export function resultSchema(request: Probe) {
  if ("items" in request) {
    const items = request.items;
    return z.array(suggestion.extend({ id: itemId })).length(items.length).refine(results =>
      results.every((result, index) => result.id === items[index]?.id &&
        validReferences(items[index].evidence, result.evidenceIds)));
  }
  return suggestion.refine(result => validReferences(request.evidence, result.evidenceIds));
}

export function successSchema(request: Probe, status: z.infer<typeof statusSchema>, detailed = false) {
  return z.strictObject({
    ok: z.literal(true), version, requestId: z.literal(request.requestId), revision: z.literal(status.revision),
    model: z.literal(status.model), result: resultSchema(request), usage: (detailed ? usageSchema : totalsSchema).nullable(), elapsedMs: count,
  });
}

/** 每条连接只接收一行。按字节计限，完整接收后才解码，避免截断多字节字符。 */
export class JsonLine {
  private chunks: Buffer[] = [];
  private length = 0;
  private done = false;

  read(chunk: Buffer): unknown {
    this.length += chunk.length;
    if (this.done || this.length > FRAME_BYTES) throw new Error("帧超限");
    this.chunks.push(chunk);
    const newline = chunk.indexOf(10);
    if (newline < 0) return undefined;
    if (newline !== chunk.length - 1) throw new Error("多余数据");
    this.done = true;
    const bytes = Buffer.concat(this.chunks);
    return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  }
}
