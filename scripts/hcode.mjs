#!/usr/bin/env node
// 默认使用桌面同账号服务。显式环境变量保留旧协议，正文只走 stdin，stdout 只写一条已校验的响应。
import { desktopSocket, overview } from "./hcode-local.mjs";
import { z } from "zod";
import { createConnection } from "node:net";
import { lstat } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import {
  DEADLINE_MS, FRAME_BYTES, SOCKET_PATH_BYTES, JsonLine, failure, failureSchema, probeSchema, statusSchema, successSchema,
} from "../src/main/inference/protocol.ts";
import * as investigation from "../src/main/investigations/contract.ts";
import { readAsyncReply } from "../src/shared/codexAsyncQuestions.ts";

/** 接受带或不带末尾 LF 的单行 JSON。读完 stdin 才能确认没有第二条请求。 */
async function readInput(schema, signal) {
  const line = new JsonLine();
  const stop = () => process.stdin.destroy();
  signal.addEventListener("abort", stop, { once: true });
  try {
    let value;
    for await (const chunk of process.stdin) value = line.read(chunk);
    if (value === undefined) value = line.read(Buffer.from("\n"));
    return schema.parse(value);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** 不半关闭写端。只接收一行，等待服务端正常关闭后再信任完整响应。 */
async function exchange(path, body, schema, signal, errors = failureSchema) {
  // 每次连接前都校验用户与私有权限。环境中的路径不能让令牌流向链接或其他用户控制的端点。
  const uid = process.getuid?.();
  const [directory, endpoint] = await Promise.all([lstat(dirname(path)), lstat(path)]);
  if (uid === undefined || !directory.isDirectory() || !endpoint.isSocket() ||
      directory.uid !== uid || endpoint.uid !== uid || (directory.mode & 0o077) || (endpoint.mode & 0o077)) {
    return failure("unauthorized");
  }
  signal.throwIfAborted();
  const { scope, ...request } = body;
  const payload = scope && scope !== "status" ? { version: 1, scope, request } : body;
  const frame = JSON.stringify(payload) + "\n";
  if (Buffer.byteLength(frame) > FRAME_BYTES) return failure("invalid_request");
  const socket = createConnection({ path, signal });
  const line = new JsonLine();
  let response;
  try {
    socket.write(frame);
    for await (const chunk of socket) {
      try {
        response = line.read(chunk);
      } catch {
        return failure("invalid_response");
      }
    }
    const parsed = schema.or(errors).safeParse(response);
    return parsed.success ? parsed.data : failure("invalid_response");
  } finally {
    socket.destroy();
  }
}

/** 只在无正文状态查询被旧宿主明确拒绝时改查基础状态。推理请求绝不重试或剥离已确认的前文。 */
async function inferenceStatus(path, base, op, signal) {
  if (base.scope === "inference" && process.env.HCODE_INFERENCE_CONTEXT === "1") {
    // 先保留对上一代仅支持结构化前文的宿主的识别能力。
    if (process.env.HCODE_INFERENCE_BATCH === "1") {
      const batch = await exchange(path, { ...base, op, contextVersion: 1, batchVersion: 1 }, statusSchema, signal);
      if (batch.ok || batch.code !== "invalid_request") return batch;
    }
    const reply = await exchange(path, { ...base, op, contextVersion: 1 }, statusSchema, signal);
    if (reply.ok || reply.code !== "invalid_request") return reply;
  }
  return exchange(path, { ...base, op }, statusSchema, signal);
}

/** 分类推理先核对当前授权版本，再提交本次探测。 */
async function inference(path, base, op, profile, signal) {
  if (op !== "run") return inferenceStatus(path, base, op, signal);
  let request;
  let expected;
  try {
    const bound = z.strictObject({ revision: z.string().min(1).max(128), request: probeSchema });
    const input = await readInput(z.union([probeSchema, bound]), signal);
    request = input.request ?? input;
    expected = input.revision;
  } catch {
    return failure("invalid_request");
  }
  const status = await inferenceStatus(path, base, "status", signal);
  if (!status.ok) return status;
  if (expected && expected !== status.revision) return failure("unauthorized");
  if (request.items && (!expected || status.batchVersion !== 1 || status.contextVersion !== 1 ||
      process.env.HCODE_INFERENCE_BATCH !== "1")) return failure("invalid_request");
  if (request.context && status.contextVersion !== 1) return failure("invalid_request");
  // 新命令遇到不支持协商的旧宿主时，保持旧的严格 v1 帧。
  const detailed = base.scope === "inference" && process.env.HCODE_INFERENCE_USAGE === "cache" &&
    (process.env.HCODE_INFERENCE_CONTEXT !== "1" || status.contextVersion === 1);
  const body = { ...base, op, profile, revision: status.revision, request, ...(detailed && { usageDetails: true }) };
  return exchange(path, body, successSchema(request, status, detailed), signal);
}

/** 每次排查命令只发一帧。任务可能已受理，不能代替调用方重新获取版本或重发。 */
async function investigate(path, base, op, signal) {
  let request = {};
  let schema = investigation.statusSchema;
  if (op !== "status") {
    const inputs = investigation.investigationSchemas(readAsyncReply);
    try {
      request = await readInput(inputs[op], signal);
    } catch {
      return failure("invalid_request");
    }
    schema = investigation.receiptSchema(op, request);
  }
  const reply = await exchange(path, { ...request, ...base, op }, schema, signal, investigation.failureSchema);
  // 即使宿主把凭据放进了格式合法的会话标识或摘要，也不能将其写入 stdout。
  if (base.token && Object.values(reply).some(value => typeof value === "string" && value.includes(base.token))) {
    return failure("invalid_response");
  }
  return reply;
}

async function main(signal) {
  const [command, op, flag, profile, output, ...rest] = process.argv.slice(2);
  if (command === "status" && op === "--json" && process.argv.length === 4) {
    return exchange(await desktopSocket(), { version: 1, scope: "status" }, overview, signal);
  }
  if (command === "projects" && op === "list" && flag === "--json" && process.argv.length === 5) {
    return exchange(await desktopSocket(), { version: 1, scope: command, op }, investigation.projectsSchema, signal);
  }
  if (command === "investigation" && op === "open" && flag === "--json" && process.argv.length === 5) {
    let request;
    try { request = await readInput(investigation.openSchema, signal); }
    catch { return failure("invalid_request"); }
    return exchange(await desktopSocket(), { version:1, scope:command, op, ...request },
      investigation.openedSchema, signal, investigation.failureSchema);
  }
  const session = command === "investigation";
  const valid = session ? ["status", "send", "get"].includes(op) :
    command === "inference" && ["status", "models", "run"].includes(op);
  const simple = flag === "--json" && process.argv.length === 5;
  if (!valid || (!simple && (flag !== "--profile" || profile !== "gworkloop" || output !== "--json" || rest.length))) {
    return failure("invalid_request");
  }
  const configured = session ? process.env.GWORKLOOP_SESSION_SOCKET : process.env.GWORKLOOP_HCODE_SOCKET;
  const token = session ? process.env.GWORKLOOP_SESSION_TOKEN : process.env.GWORKLOOP_HCODE_TOKEN;
  const local = configured === undefined && token === undefined;
  const path = local ? await desktopSocket() : configured;
  if (!path || !isAbsolute(path) || process.platform === "win32" || Buffer.byteLength(path) > SOCKET_PATH_BYTES) return failure("unavailable");
  if (!local && !token) return failure("unauthorized");
  const base = local ? { version: 1, scope: command } : { version: 1, token };
  return session ? investigate(path, base, op, signal) : inference(path, base, op, "gworkloop", signal);
}

const controller = new AbortController();
const timer = setTimeout(() => controller.abort(), DEADLINE_MS);
let reply;
try {
  reply = await main(controller.signal);
} catch {
  reply = failure("unavailable");
} finally {
  clearTimeout(timer);
}
if (controller.signal.aborted) reply = failure("timeout");
process.exitCode = reply.ok ? 0 : 1;
process.stdout.write(JSON.stringify(reply) + "\n");
