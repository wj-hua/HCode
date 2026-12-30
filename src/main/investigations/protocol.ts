// GWorkLoop 排查会话 v1 契约。只定义请求校验和对外字段，不包含令牌、会话或执行逻辑。
import { z } from "zod";
import { readAsyncReply } from "../../shared/codexAsyncQuestions.js";

export const SUMMARY_LENGTH = 2000;
const version = z.literal(1);
const token = z.string();
const identifier = z.string().min(1).max(200);
const scope = { version, token, revision: identifier, projectPath: z.string().min(1).max(4096), requestId: z.uuid() };

// 这些前缀会让 HCode 改走 Codex 审查或压缩接口，不再是带明确沙箱参数的普通回合。
const NATIVE_COMMAND = /^\s*\/(?:review|compact)(?:\s|$)/i;

const text = z.string().refine(value => value.trim().length > 0 && value.isWellFormed() && !value.includes("\0") &&
  !NATIVE_COMMAND.test(value) && readAsyncReply(value).length === 0);

export const requestSchema = z.discriminatedUnion("op", [
  z.strictObject({ version, token, op: z.literal("status") }),
  z.strictObject({ ...scope, op: z.literal("get") }),
  z.strictObject({
    ...scope, op: z.literal("send"), policy: z.enum(["diagnose_first", "fix_ready"]), text,
    resumeSessionId: identifier.optional(),
  }),
]);
export type SendRequest = Extract<z.infer<typeof requestSchema>, { op: "send" }>;
export type InvestigationPolicy = SendRequest["policy"];
export type InvestigationState = "running" | "succeeded" | "failed" | "cancelled" | "unknown";

type FailureCode = "unauthorized" | "invalid_request" | "unavailable" | "busy" | "duplicate" | "not_found" | "conflict";
export function failure(code: FailureCode) {
  return { ok: false, version: 1, code } as const;
}

/** 按 UTF-16 长度截断，末尾若切开代理对就丢弃半个字符，保证输出是有效文本。 */
export function summarize(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const summary = trimmed.slice(0, SUMMARY_LENGTH);
  return /[\uD800-\uDBFF]$/.test(summary) ? summary.slice(0, -1) : summary;
}
