// 只在临时目录运行交接脚本，用替身 pnpm 记录命令，不打开终端或操作正式安装。
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, vi } from "vitest";
import { launchExternalInstaller } from "./external.mjs";

const executeFile = promisify(execFile);
const roots = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

async function prepare(verifyOnly, exitCode = 0) {
  const root = await fs.mkdtemp(join(tmpdir(), "hcode 交接 '$(false) "));
  roots.push(root);
  const projectRoot = join(root, "work tree");
  await fs.mkdir(projectRoot);
  await fs.writeFile(join(root, "pnpm"), `#!/bin/sh
echo "cwd=$(pwd -P)"
echo "args=$*"
echo "problem" >&2
exit ${exitCode}
`, { mode: 0o700 });
  vi.stubEnv("PATH", root + ":" + process.env.PATH);
  vi.stubEnv("HCODE_SIGN_IDENTITY", undefined);
  vi.stubEnv("UNRELATED_TOKEN", "must-not-appear");
  const openTerminal = vi.fn();
  const job = await launchExternalInstaller({ projectRoot, cacheDirectory: root, verifyOnly }, openTerminal);
  const [command] = openTerminal.mock.calls[0];
  expect(dirname(command)).toBe(job);
  expect((await fs.stat(job)).mode & 0o077).toBe(0);
  expect(await fs.readFile(command, "utf8")).not.toContain("must-not-appear");
  return { command, job, projectRoot };
}

it.each([[true, "--verify-only"], [false, "--relaunch"]])("外部终端按原工作区执行，验证模式 %s", async (verifyOnly, mode) => {
  const { command, job, projectRoot } = await prepare(verifyOnly);
  await executeFile(command, [], { env: { PATH: "/usr/bin:/bin" } });
  const log = await fs.readFile(join(job, "install.log"), "utf8");
  expect(log).toContain("cwd=" + await fs.realpath(projectRoot));
  expect(log).toContain("args=install:app " + mode);
  expect(log).toContain("problem");
  expect(await fs.readFile(join(job, "exit-code"), "utf8")).toBe("0\n");
  await expect(fs.stat(command)).rejects.toMatchObject({ code: "ENOENT" });
});

it("构建失败不会被日志管道掩盖，保留外部退出码", async () => {
  const { command, job } = await prepare(false, 23);
  await expect(executeFile(command)).rejects.toMatchObject({ code: 23 });
  expect(await fs.readFile(join(job, "exit-code"), "utf8")).toBe("23\n");
});

it("系统终端打开失败时报告原因并清除未执行的入口", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "hcode-open-"));
  roots.push(root);
  const launch = () => { throw new Error("终端不可用"); };
  await expect(launchExternalInstaller({ projectRoot: root, cacheDirectory: root, verifyOnly: true }, launch))
    .rejects.toThrow("终端不可用");
  expect(await fs.readdir(root)).toEqual([]);
});

it.each([0, 23])("同一任务入口被重新执行时不重跑，也不覆盖首次结果 %s", async (exitCode) => {
  const { command, job } = await prepare(false, exitCode);
  const script = await fs.readFile(command);
  const first = executeFile(command);
  if (exitCode) await expect(first).rejects.toMatchObject({ code: exitCode });
  else await first;
  const log = join(job, "install.log");
  await fs.appendFile(log, "首次执行结束\n");
  await fs.writeFile(command, script, { mode: 0o700 });
  await expect(executeFile(command)).rejects.toMatchObject({ stderr: expect.stringContaining("已执行") });
  expect(await fs.readFile(log, "utf8")).toContain("首次执行结束");
  expect(await fs.readFile(join(job, "exit-code"), "utf8")).toBe(exitCode + "\n");
});
