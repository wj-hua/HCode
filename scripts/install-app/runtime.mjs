// 安装运行期边界：跨工作区互斥，以及正式 App 的正常退出和安装后启动；不强制终止进程。
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";

const executeFile = promisify(execFile);
const QUIT_TIMEOUT_MS = 15_000;
const STARTUP_CHECK_MS = 5_000;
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

async function processes(execute = executeFile) {
  const { stdout } = await execute("/bin/ps", ["-axo", "pid=,ppid=,tty=,comm="]);
  return stdout.split("\n").flatMap(line => {
    const fields = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    return fields ? [{ pid: Number(fields[1]), parentPid: Number(fields[2]), tty: fields[3], executable: fields[4] }] : [];
  });
}

/** 后台服务成功退出后也可能被 launchd 重新拉起，须在交接、构建或拿锁前拦截。
 * 用控制终端判断，允许终端将输出重定向到日志。无终端的桌面代理只能发起交接。
 */
export async function assertInstallerOrigin(target, external, execute = executeFile) {
  const byPid = new Map((await processes(execute)).map(record => [record.pid, record]));
  let current = byPid.get(process.pid);
  let desktop = false;
  const terminal = current && !/^\?+$/.test(current.tty);
  while (current && current.pid !== 1) {
    if (!external && current.executable.startsWith(`${target}/Contents/`)) {
      throw new Error("安装命令正在 HCode 自己的进程树中运行。请用 pnpm install:app --external 交给系统终端执行。");
    }
    if (current.executable.includes(".app/Contents/MacOS/")) desktop = true;
    current = byPid.get(current.parentPid);
  }
  if (!terminal && !(external && desktop)) {
    throw new Error("拒绝无终端的后台安装。请在独立系统终端执行 pnpm install:app，桌面代理请使用 --external。");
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

/** 替换已提交后复核签名和主进程。启动失败单独报告，不能将已完成的安装误报为已回滚。 */
export async function relaunchInstalledApp(target, execute = executeFile) {
  try {
    await execute("/usr/bin/codesign", ["--verify", "--deep", "--strict", target]);
    await execute("/usr/bin/open", [target]);
    await setTimeout(STARTUP_CHECK_MS);
    const executable = join(target, "Contents", "MacOS", "HCode");
    const running = (await processes(execute)).find(record => record.executable === executable);
    if (!running) throw new Error("未检测到 HCode 主进程");
    return running.pid;
  } catch (error) {
    throw new Error("新版已安装，但签名复查或启动确认失败，请查看详细错误。", { cause: error });
  }
}
