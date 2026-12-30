// 仓库内 Node 24+ 客户端。凭据只来自环境，正文只来自 stdin，stdout 只写一条已校验的 v1 响应。
import { createConnection } from "node:net";
import { lstat } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import {
  DEADLINE_MS, FRAME_BYTES, SOCKET_PATH_BYTES, JsonLine, failure, failureSchema, probeSchema, statusSchema, successSchema,
} from "../src/main/inference/protocol.ts";

/** 接受带或不带末尾 LF 的单行 JSON。读完 stdin 才能确认没有第二条请求。 */
async function readProbe(signal) {
  const line = new JsonLine();
  const stop = () => process.stdin.destroy();
  signal.addEventListener("abort", stop, { once: true });
  try {
    let value;
    for await (const chunk of process.stdin) value = line.read(chunk);
    if (value === undefined) value = line.read(Buffer.from("\n"));
    return probeSchema.parse(value);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** 不半关闭写端。只接收一行，等待服务端正常关闭后再信任完整响应。 */
async function exchange(path, body, schema, signal) {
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
    const parsed = schema.or(failureSchema).safeParse(response);
    return parsed.success ? parsed.data : failure("invalid_response");
  } finally {
    socket.destroy();
  }
}

async function main(signal) {
  const [command, op, flag, profile, output, ...rest] = process.argv.slice(2);
  if (command !== "inference" || !["status", "models", "run"].includes(op) ||
      flag !== "--profile" || profile !== "gworkloop" || output !== "--json" || rest.length) {
    return failure("invalid_request");
  }
  const path = process.env.GWORKLOOP_HCODE_SOCKET;
  const token = process.env.GWORKLOOP_HCODE_TOKEN;
  if (!path || !isAbsolute(path) || process.platform === "win32" || Buffer.byteLength(path) > SOCKET_PATH_BYTES) return failure("unavailable");
  if (!token) return failure("unauthorized");
  const base = { version: 1, token };
  if (op !== "run") return exchange(path, { ...base, op }, statusSchema, signal);
  let request;
  try {
    request = await readProbe(signal);
  } catch {
    return failure("invalid_request");
  }
  const status = await exchange(path, { ...base, op: "status" }, statusSchema, signal);
  if (!status.ok) return status;
  return exchange(path, { ...base, op, profile, revision: status.revision, request }, successSchema(request, status), signal);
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
