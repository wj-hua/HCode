// 仅供完全放行的 API 回合执行。以项目为起始目录，无文件系统沙箱，不继承宿主的渠道密钥。
import { spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { z } from "zod";
import type { HostedTool } from "../../sessions/researchRuntime.js";

const TIMEOUT_MS = 120_000;
const OUTPUT_LIMIT = 64 * 1024;

/** 只等待前台命令。取消、超时和命令退出都收回同一进程组，避免普通子进程继续占住输出管道。 */
function executeCommand(cwd: string, command: string, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<string>((resolve, reject) => {
    const child = spawn("/bin/zsh", ["-f", "-c", command], {
      cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH, HOME: homedir(), TMPDIR: tmpdir(), LANG: "en_US.UTF-8" },
    });
    const output: Buffer[] = [];
    let length = 0;
    const append = (part: Buffer) => {
      if (length < OUTPUT_LIMIT) output.push(part.subarray(0, OUTPUT_LIMIT - length));
      length += part.length;
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const stop = AbortSignal.any([signal, timeout]);
    const terminate = () => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") reject(error);
      }
    };
    stop.addEventListener("abort", terminate, { once: true });
    child.once("error", reject);
    child.once("exit", terminate);
    child.once("close", (code) => {
      stop.removeEventListener("abort", terminate);
      const text = Buffer.concat(output).toString("utf8") + (length > OUTPUT_LIMIT ? "\n[输出已截断]" : "");
      if (stop.aborted) return reject(new CommandFailure("命令已停止或超时"));
      if (code !== 0) return reject(new CommandFailure("命令退出码 " + code + "\n" + text));
      resolve(text || "命令执行成功");
    });
  });
}

export class CommandFailure extends Error {}

export function commandTool(root: string, signal: AbortSignal): HostedTool {
  return {
    name: "run_command",
    description: "用 zsh 在项目目录执行一条前台命令。最长 120 秒，合并输出上限 64 KiB。",
    schema: { command: z.string().min(1).max(16384) },
    execute: (input) => executeCommand(root, String(input.command), signal),
  };
}
