// Harness 宿主插件。只监听当前用户的 Unix 套接字，每条连接承载一个操作，不暴露 Gateway 或桌面令牌。
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { chmodSync, mkdirSync, lstatSync, writeFileSync, renameSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dispatch } from "./session.mjs";

export const name = "hcode-bridge";
export const inject = ["typertGateway", "sessionController", "jobController", "jobs", "connection", "llm"];

/** 只允许目标用户访问。随机文件名避免崩溃后误删、接管另一个实例的监听地址。 */
export async function apply(ctx) {
  const dir = join(process.env.DSH_HOME || join(homedir(), ".dsh"), "hcode");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077) throw Error("HCode 目录需要当前用户独占");
  const file = randomUUID().slice(0, 12) + ".sock";
  const address = join(dir, file);
  const clients = new Set();
  const server = createServer((socket) => {
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    serve(ctx, socket);
  });
  ctx.effect(() => () => {
    for (const client of clients) client.destroy();
    server.close();
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(address, resolve);
  });
  chmodSync(address, 0o600);
  writeFileSync(address + ".tmp", file, { mode: 0o600, flag: "wx" });
  renameSync(address + ".tmp", join(dir, "active"));
}

/** 限制输入和慢读者，连接断开会撤销所有订阅，不会中断原桌面任务。 */
function serve(ctx, socket) {
  const control = new AbortController();
  socket.once("close", () => control.abort());
  socket.on("error", () => socket.destroy());
  socket.setTimeout(10000, () => socket.destroy());
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", function read(chunk) {
    buffer += chunk;
    if (buffer.length > 32 * 1024 * 1024) return socket.destroy();
    if (!buffer.includes("\n")) return;
    socket.off("data", read);
    socket.setTimeout(0);
    const emit = (value) => {
      if (socket.destroyed || socket.writableLength > 32 * 1024 * 1024) return socket.destroy();
      const packet = JSON.stringify(value) + "\n";
      // 回放多张图片时等上一条消息写完再读取下一条，避免正常的大图历史触发慢读者断线。
      if (value.event?.type === "user/message") return new Promise(resolve => socket.write(packet, resolve));
      socket.write(packet);
    };
    const respond = async () => {
      try {
        const result = await dispatch(ctx, JSON.parse(buffer), emit, control.signal, socket);
        emit({ result });
      } catch (error) {
        // 原生错误可能带路径、提示和供应商回包。只回传已知错误码。
        const code = typeof error.code === "string" && /^[a-z0-9/-]{1,64}$/.test(error.code) ? error.code : "bridge/failure";
        emit({ error: code });
      } finally {
        socket.end();
      }
    };
    void respond();
  });
}
