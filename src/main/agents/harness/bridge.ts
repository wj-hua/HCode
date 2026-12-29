// 本机 Unix 通道。只信任当前用户独占的插件目录，不从会话或渲染进程接受套接字路径。
import { HARNESS_OFFLINE as offline } from "../../../shared/agents.js";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { lstatSync, readFileSync } from "node:fs";
import { z } from "zod";
const codes: Record<string, string> = {
  "session/project-mismatch": "Harness 会话不存在或项目不匹配",
  "session/unknown-permission": "无法确认 Harness 会话权限，请先在桌面端打开",
  "session/high-privilege": "此会话超出工作区权限，请核对 Harness 中的权限后选择「允许高权限会话」",
  "session/busy": "原会话仍在执行或等待审批，请在 Harness 中查看",
  "session/writer-held": "会话已由另一个 Harness 进程持有",
};
export class HarnessBridge {
  constructor(private dir = join(process.env.DSH_HOME || join(homedir(), ".dsh"), "hcode")) {}
  private address() {
    try {
      const dir = lstatSync(this.dir);
      if (!dir.isDirectory() || dir.uid !== process.getuid?.() || dir.mode & 0o077) throw Error("Harness 桥接目录权限异常");
      const file = readFileSync(join(this.dir, "active"), "utf8");
      if (!/^[a-f0-9-]{12}\.sock$/.test(file)) throw Error("Harness 桥接地址无效");
      const address = join(this.dir, file);
      const socket = lstatSync(address);
      if (!socket.isSocket() || socket.uid !== dir.uid || socket.mode & 0o077) throw Error("Harness 桥接身份无效");
      return address;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw Error(offline);
      throw error;
    }
  }
  /** 只在收到完整终态时成功。流中断交由调用者标记结果未知，绝不重发。 */
  async request<T>(
    input: object,
    schema: z.ZodType<T>,
    onFrame?: (frame: Record<string, unknown>, reply: (response: object) => void) => void,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    const socket = connect(this.address());
    const cancel = () => socket.destroy();
    signal?.addEventListener("abort", cancel, { once: true });
    socket.setTimeout(15000, () => socket.destroy(Error("Harness 桥接超时")));
    socket.setEncoding("utf8");
    socket.write(JSON.stringify(input) + "\n");
    let buffer = "";
    try {
      for await (const chunk of socket) {
        buffer += chunk;
        let end: number;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const frame = z.record(z.string(), z.unknown()).parse(JSON.parse(buffer.slice(0, end)));
          buffer = buffer.slice(end + 1);
          if (typeof frame.error === "string") throw Error(codes[frame.error] ?? "Harness 操作失败（" + frame.error + "）");
          if ("result" in frame) return schema.parse(frame.result);
          if (!onFrame) throw Error("Harness 返回意外的事件");
          onFrame(frame, response => {
            if (!socket.destroyed && socket.writable) socket.write(JSON.stringify(response) + "\n");
          });
          if (frame.ready) socket.setTimeout(0);
        }
        if (buffer.length > 32 * 1024 * 1024) throw Error("Harness 数据帧过大");
      }
      throw Error("Harness 连接已断开，请重新打开原会话核对结果");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ECONNREFUSED") throw Error(offline);
      if (error instanceof z.ZodError || error instanceof SyntaxError) throw Error("Harness 桥接协议不匹配");
      throw error;
    } finally {
      signal?.removeEventListener("abort", cancel);
      socket.destroy();
    }
  }
}
