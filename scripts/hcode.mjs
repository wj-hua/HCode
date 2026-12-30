// 仓库内 Node 24+ 客户端。凭据只来自环境，正文只来自 stdin，stdout 只写一条已校验的 v1 响应。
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
  const frame = JSON.stringify(body) + "\n";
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

/** 分类推理先核对当前授权版本，再提交本次探测。 */
async function inference(path, base, op, profile, signal) {
  if (op !== "run") return exchange(path, { ...base, op }, statusSchema, signal);
  let request;
  try {
    request = await readInput(probeSchema, signal);
  } catch {
    return failure("invalid_request");
  }
  const status = await exchange(path, { ...base, op: "status" }, statusSchema, signal);
  if (!status.ok) return status;
  return exchange(path, { ...base, op, profile, revision: status.revision, request }, successSchema(request, status), signal);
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
  if (Object.values(reply).some(value => typeof value === "string" && value.includes(base.token))) {
    return failure("invalid_response");
  }
  return reply;
}

async function main(signal) {
  const [command, op, flag, profile, output, ...rest] = process.argv.slice(2);
  const session = command === "investigation";
  const valid = session ? ["status", "send", "get"].includes(op) :
    command === "inference" && ["status", "models", "run"].includes(op);
  if (!valid || flag !== "--profile" || profile !== "gworkloop" || output !== "--json" || rest.length) {
    return failure("invalid_request");
  }
  const path = session ? process.env.GWORKLOOP_SESSION_SOCKET : process.env.GWORKLOOP_HCODE_SOCKET;
  const token = session ? process.env.GWORKLOOP_SESSION_TOKEN : process.env.GWORKLOOP_HCODE_TOKEN;
  if (!path || !isAbsolute(path) || process.platform === "win32" || Buffer.byteLength(path) > SOCKET_PATH_BYTES) return failure("unavailable");
  if (!token) return failure("unauthorized");
  const base = { version: 1, token };
  return session ? investigate(path, base, op, signal) : inference(path, base, op, profile, signal);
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
