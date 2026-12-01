// 验证安装入口和互斥约束；锁仅创建在测试临时目录，不调用正式 App 的退出操作。
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { withInstallerLock } from "./runtime.mjs";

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
  expect(stdout).not.toContain("构建并打包 ARM64 应用…");
});

it("不接受任意安装目标或未知参数", async () => {
  await expect(executeFile(process.execPath, [entry, "--target=/tmp/other.app"])).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("不支持的参数"),
  });
});
