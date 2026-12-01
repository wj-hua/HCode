// 安装运行期边界：跨工作区互斥，以及正式 App 的正常退出；不强制终止进程。
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";

const executeFile = promisify(execFile);
const QUIT_TIMEOUT_MS = 15_000;
const PROCESS_POLL_MS = 250;
const QUIT_SCRIPT = "on run argv\ntell application (item 1 of argv) to quit\nend run";

/** 同一账号下多个工作区共享安装锁；异常终止遗留的锁需要核对进程后显式清理。 */
export async function withInstallerLock(cacheDirectory, action) {
  await fs.mkdir(cacheDirectory, { recursive: true });
  const lockPath = join(cacheDirectory, "install.lock");
  let lock;
  try {
    lock = await fs.open(lockPath, "wx", 0o600);
  } catch (error) {
    if (error.code === "EEXIST") throw new Error(`已有安装锁：${lockPath}。请等待安装完成；若上次异常退出，请核对锁内 PID 已结束后再删除此锁。`, { cause: error });
    throw error;
  }
  try {
    await lock.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    return await action();
  } finally {
    await lock.close();
    await fs.unlink(lockPath);
  }
}

async function processes() {
  const { stdout } = await executeFile("/bin/ps", ["-axo", "pid=,ppid=,comm="]);
  return stdout.split("\n").flatMap(line => {
    const fields = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    return fields ? [{ pid: Number(fields[1]), parentPid: Number(fields[2]), executable: fields[3] }] : [];
  });
}

/** HCode 退出会结束内置终端和代理；拒绝从其进程树内执行替换，避免安装者中途被杀。 */
export async function assertExternalInstaller(target) {
  const byPid = new Map((await processes()).map(record => [record.pid, record]));
  let current = byPid.get(process.pid);
  while (current) {
    if (current.executable.startsWith(`${target}/Contents/`)) {
      throw new Error("安装命令正在 HCode 自己的进程树中运行。请在系统终端执行 pnpm install:app，避免退出 HCode 时中断安装。");
    }
    current = byPid.get(current.parentPid);
  }
}

/** 按 App 的完整安装路径请求正常退出，并等所有该包内进程结束后才允许替换。 */
export async function quitInstalledApp(target) {
  const isRunning = async () => (await processes()).some(record => record.executable.startsWith(`${target}/Contents/`));
  if (!await isRunning()) return;
  const deadline = Date.now() + QUIT_TIMEOUT_MS;
  try {
    await executeFile("/usr/bin/osascript", ["-e", QUIT_SCRIPT, target], { timeout: QUIT_TIMEOUT_MS });
  } catch (error) {
    throw new Error("无法正常退出 HCode，已停止替换。请先保存工作并退出应用。", { cause: error });
  }
  while (await isRunning()) {
    if (Date.now() >= deadline) throw new Error("HCode 仍在运行，已停止替换；不会强制结束进程。");
    await setTimeout(PROCESS_POLL_MS);
  }
}
