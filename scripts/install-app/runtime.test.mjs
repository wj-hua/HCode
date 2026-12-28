// 验证安装入口和互斥约束；锁仅创建在测试临时目录，不调用正式 App 的退出操作。
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { assertInstallerOrigin, relaunchInstalledApp, withInstallerLock } from "./runtime.mjs";

// 只跳过复查前的等待，外部命令和进程列表由测试提供。
vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn() }));

const executeFile = promisify(execFile);
const entry = fileURLToPath(new URL("../install-app.mjs", import.meta.url));
const temporaryRoots = [];

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

it("第二个安装者不能进入，失败后释放锁且允许再次运行", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "hcode-install-lock-"));
  temporaryRoots.push(root);
  await expect(withInstallerLock(root, async () => {
    await expect(withInstallerLock(root, async () => { throw new Error("不应进入"); })).rejects.toThrow("已有安装锁");
    throw new Error("模拟构建失败");
  })).rejects.toThrow("模拟构建失败");
  await expect(fs.stat(join(root, "install.lock"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await withInstallerLock(root, async () => "重新安装成功")).toBe("重新安装成功");
});

it("帮助列出固定安装路径和仅验证模式，不触发构建", async () => {
  const { stdout } = await executeFile(process.execPath, [entry, "--help"]);
  expect(stdout).toContain("/Applications/HCode.app");
  expect(stdout).toContain("--verify-only");
  expect(stdout).toContain("--external");
  expect(stdout).toContain("--relaunch");
  expect(stdout).not.toContain("构建并打包 ARM64 应用…");
});

it("不接受任意安装目标或未知参数", async () => {
  await expect(executeFile(process.execPath, [entry, "--target=/tmp/other.app"])).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("不支持的参数"),
  });
});

it.each([["--external", "--target=other"], ["--relaunch", "--verify-only"], ["--external", "--relaunch"]])(
  "拒绝未支持的组合 %s %s，不能误触发正式安装",
  async (...args) => {
    await expect(executeFile(process.execPath, [entry, ...args])).rejects.toMatchObject({
      code: 1, stderr: expect.stringContaining("不支持的参数"),
    });
  },
);

const installedApp = "/fixture/HCode.app";

it("安装后复查签名，按应用路径启动并只认该包的主进程", async () => {
  const execute = vi.fn().mockResolvedValue({ stdout: [
    "11 1 ?? /other/HCode.app/Contents/MacOS/HCode",
    "12 1 ?? /fixture/HCode.app/Contents/MacOS/HCode Helper",
    "13 1 ?? /fixture/HCode.app/Contents/MacOS/HCode",
  ].join("\n") });
  expect(await relaunchInstalledApp(installedApp, execute)).toBe(13);
  expect(execute.mock.calls).toEqual([
    ["/usr/bin/codesign", ["--verify", "--deep", "--strict", installedApp]],
    ["/usr/bin/open", [installedApp]],
    ["/bin/ps", ["-axo", "pid=,ppid=,tty=,comm="]],
  ]);
});

it("签名复查失败时不打开应用，保留原始错误", async () => {
  const cause = new Error("签名无效");
  const execute = vi.fn().mockRejectedValue(cause);
  await expect(relaunchInstalledApp(installedApp, execute)).rejects.toMatchObject({
    message: expect.stringContaining("新版已安装"), cause,
  });
  expect(execute).toHaveBeenCalledTimes(1);
});

it("打开命令返回成功但只有其他路径的进程时不能报告启动成功", async () => {
  const execute = vi.fn().mockResolvedValue({ stdout: "11 1 ?? /other/HCode.app/Contents/MacOS/HCode" });
  await expect(relaunchInstalledApp(installedApp, execute)).rejects.toMatchObject({
    cause: expect.objectContaining({ message: "未检测到 HCode 主进程" }),
  });
});

// 模拟相同后台任务在前一次安装锁释放后重新拉起 shell，不启动系统服务。
function origin(parent, external, tty = "??") {
  const stdout = [
    "1 0 ?? /sbin/launchd",
    "20001 1 ?? " + parent,
    "20002 20001 " + tty + " /bin/zsh",
    process.pid + " 20002 " + tty + " /opt/homebrew/bin/node",
  ].join("\n");
  return assertInstallerOrigin(installedApp, external, async () => ({ stdout }));
}

it.each([true, false])("拒绝无终端的 launchd 脚本直接安装或发起外部交接 %s", async (external) => {
  await expect(origin("/bin/zsh", external)).rejects.toThrow("后台");
});

it("HCode 只可交接，独立系统终端可以直接安装", async () => {
  const hcode = installedApp + "/Contents/MacOS/HCode";
  await expect(origin(hcode, true)).resolves.toBeUndefined();
  await expect(origin(hcode, false, "ttys002")).rejects.toThrow("进程树");
  await expect(origin("/usr/bin/login", false, "ttys003")).resolves.toBeUndefined();
});
