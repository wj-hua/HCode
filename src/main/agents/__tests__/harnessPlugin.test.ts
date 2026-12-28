// 桌面插件目录必须在 ASAR 之外，且内容完整，才能交给独立的 Harness 宿主加载。
import { expect, it } from "vitest";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { harnessPluginPath } from "../harness/pluginPath.js";
import { checkRemoteInvoke } from "../../remoteControl/policy.js";

it("返回完整的本地插件目录，禁止从远程读取", async () => {
  expect(await harnessPluginPath(process.cwd())).toBe(resolve("plugins/hcode-harness"));
  expect(checkRemoteInvoke({ projectPaths: () => [], attachmentsDir: "", sessionState: () => undefined }, "harness:pluginPath", [])).toBe(false);
});

it("缺少插件或只有清单时不提供无效地址", async () => {
  const root = await mkdtemp(join(tmpdir(), "hcode plugin "));
  try {
    await expect(harnessPluginPath(root)).rejects.toThrow("插件不完整");
    const dir = join(root, "plugins/hcode-harness");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "package.json"), "{}");
    await expect(harnessPluginPath(root)).rejects.toThrow("插件不完整");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
