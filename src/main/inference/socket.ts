// 本地专用传输。独占随机目录，按连接计算绝对超时，撤销时连同尚未发满一行的连接一起关闭。
import { chmodSync, mkdtempSync, rmdirSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { DEADLINE_MS, failure, JsonLine, SOCKET_PATH_BYTES } from "./protocol.js";

type Dispatch = (input: unknown, signal: AbortSignal) => Promise<object>;
type TransportFailures = Record<"invalid" | "unavailable" | "timeout" | "closed", object>;

const INFERENCE_FAILURES: TransportFailures = {
  invalid: failure("invalid_request"),
  unavailable: failure("unavailable"),
  timeout: failure("timeout"),
  closed: failure("cancelled"),
};

/** 取消不等待上游响应。即使模型忽略 AbortSignal，迟到的分片和结果也无法再次写入。 */
function serve(socket: Socket, dispatch: Dispatch, failures: TransportFailures) {
  const controller = new AbortController();
  const line = new JsonLine();
  const timer = setTimeout(() => finish(failures.timeout), DEADLINE_MS);
  let closed = false;
  function finish(response?: object) {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    controller.abort();
    if (!response || !socket.writable) return socket.destroy();
    socket.end(JSON.stringify(response) + "\n");
    socket.destroySoon();
  }

  socket.on("end", () => finish());
  socket.on("error", () => finish());
  socket.on("close", () => finish());
  socket.on("data", async chunk => {
    if (closed) return;
    let input: unknown;
    try {
      input = line.read(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    } catch {
      return finish(failures.invalid);
    }
    if (input === undefined) return;
    try {
      finish(await dispatch(input, controller.signal));
    } catch {
      finish(failures.unavailable);
    }
  });
  return () => finish(failures.closed);
}

/**
 * 先收紧目录权限，再监听并设置 socket 权限，成功后才可交付路径和令牌。
 * 分类和排查授权各自监听独立目录。错误码集合不同，由调用方提供传输层的失败响应。
 */
export async function listenPrivate(root: string, dispatch: Dispatch, onFailure: () => void, failures = INFERENCE_FAILURES) {
  if (process.platform === "win32") throw new Error("需要 Unix socket");
  const directory = mkdtempSync(join(root, "hci-"));
  const socket = join(directory, "v1");
  const connections = new Set<() => void>();
  const server = createServer(client => {
    const cancel = serve(client, dispatch, failures);
    connections.add(cancel);
    client.once("close", () => connections.delete(cancel));
  });
  server.maxConnections = 16;
  function close() {
    for (const cancel of connections) cancel();
    if (server.listening) server.close();
    // Node 关闭 Unix 监听器时自行移除 socket，禁止递归删除意外出现的其他文件。
    try {
      rmdirSync(directory);
    } catch (error) {
      // 监听已关闭，清理失败不能阻断主进程的其他退出操作，也不能把本机路径带入日志。
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("本地授权临时目录清理失败");
    }
  }
  try {
    if (Buffer.byteLength(socket) > SOCKET_PATH_BYTES) throw new Error("本地路径过长");
    chmodSync(directory, 0o700);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, () => {
        server.off("error", reject);
        server.on("error", onFailure);
        resolve();
      });
    });
    chmodSync(socket, 0o600);
    return { socket, close };
  } catch (error) {
    close();
    throw error;
  }
}
