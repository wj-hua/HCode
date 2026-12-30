// 桌面端排查协议。使用与 CLI 相同的 v1 校验，并在生成回执时限制摘要长度。
import type { z } from "zod";
import { readAsyncReply } from "../../shared/codexAsyncQuestions.js";
import { investigationSchemas, SUMMARY_LENGTH } from "./contract.js";

export { failure, SUMMARY_LENGTH, type InvestigationState } from "./contract.js";
export const { requestSchema } = investigationSchemas(readAsyncReply);
export type SendRequest = Extract<z.infer<typeof requestSchema>, { op: "send" }>;
export type InvestigationPolicy = SendRequest["policy"];

/** 按 UTF-16 长度截断，末尾若切开代理对就丢弃半个字符，保证输出是有效文本。 */
export function summarize(value: string) {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const summary = trimmed.slice(0, SUMMARY_LENGTH);
  return /[\uD800-\uDBFF]$/.test(summary) ? summary.slice(0, -1) : summary;
}
