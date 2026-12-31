// Node 24 CLI 与桌面主进程共用的排查 v1 契约。不依赖 Electron、项目状态或具体传输。
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";

export const SUMMARY_LENGTH = 2000;
const version = z.literal(1);
const token = z.string();
const identifier = z.string().min(1).max(200);
const projectPath = z.string().min(1).max(4096)
  .refine(path => path.isWellFormed() && !path.includes("\0") && isAbsolute(path) && resolve(path) === path);
const get = z.strictObject({ revision: identifier, projectPath, requestId: z.uuid() });

// 这些前缀会让 HCode 改走 Codex 审查或压缩接口，不再是带明确沙箱参数的普通回合。
const NATIVE_COMMAND = /^\s*\/(?:review|compact)(?:\s|$)/i;

/** 桌面构建解析 .js，原生 Node 加载 .ts。由入口传入同一 Codex 信封解析器。 */
export function investigationSchemas(readAsyncReply: (value: string) => readonly unknown[]) {
  const text = z.string().refine(value => value.trim().length > 0 && value.isWellFormed() && !value.includes("\0") &&
    !NATIVE_COMMAND.test(value) && readAsyncReply(value).length === 0);
  const send = get.extend({ policy: z.enum(["diagnose_first", "fix_ready"]), text, resumeSessionId: identifier.optional() });
  const requestSchema = z.discriminatedUnion("op", [
    z.strictObject({ version, token, op: z.literal("status") }),
    get.extend({ version, token, op: z.literal("get") }),
    send.extend({ version, token, op: z.literal("send") }),
  ]);
  return { get, send, requestSchema };
}

const errorCode = z.enum(["unauthorized", "invalid_request", "unavailable", "busy", "duplicate", "not_found", "conflict"]);
export const failureSchema = z.strictObject({ ok: z.literal(false), version, code: errorCode });
export function failure(code: z.infer<typeof errorCode>) {
  return { ok: false, version: 1, code } as const;
}

const success = { ok: z.literal(true), version };
export const statusSchema = z.strictObject({ ...success, revision: identifier, projectPath: z.null(), allowFix: z.boolean(),
  allowDiagnose: z.literal(false).optional(),
}).refine(status => status.allowDiagnose !== false || status.allowFix);
// 仅同账号桌面 CLI 支持目录与跳转。传统授权套接字不增加入口。
export const projectsSchema = z.strictObject({ ...success, projects: z.array(z.strictObject({
  directory: projectPath, name: z.string().min(1).max(256),
})) });
export const openSchema = get.extend({sessionId: identifier});
export const openedSchema = z.strictObject({ ...success, opened: z.literal(true) });
const state = z.enum(["running", "succeeded", "failed", "cancelled", "unknown"]);
export type InvestigationState = z.infer<typeof state>;

/** 不接受其他项目或版本的回执。send 只确认受理，get 仅在完成时才能带原生答复摘要。 */
export function receiptSchema(op: "send" | "get", request: z.infer<typeof get> & { resumeSessionId?: string }) {
  return z.strictObject({
    ...success, requestId: z.literal(request.requestId), revision: z.literal(request.revision),
    projectPath: z.literal(request.projectPath), state, sessionId: identifier.nullable(),
    summary: z.string().min(1).max(SUMMARY_LENGTH).refine(value => value.isWellFormed()).nullable(),
  }).refine(reply => {
    // 新会话的 ID 可能先于受理回执返回，续接则必须始终指向原会话。
    if (op === "send") return reply.state === "running" && reply.summary === null &&
      (!request.resumeSessionId || reply.sessionId === request.resumeSessionId);
    return reply.state === "succeeded" ? reply.sessionId !== null : reply.summary === null;
  });
}
