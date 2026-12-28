// 在临时目录使用真实 macOS 复制/归档命令验证安装，不接触正式应用或用户资料。
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installApp } from "./install.mjs";
import { signLocalBuild } from "./signing.mjs";
import { validateSigningScope } from "./bundle.mjs";

const BUNDLE_ID = "com.mino.hcode";
const temporaryRoots = [];
const executeFile = promisify(execFile);

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryRoots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

async function makeApp(path, version, bundleId = BUNDLE_ID) {
  await fs.mkdir(join(path, "Contents", "MacOS"), { recursive: true });
  await fs.mkdir(join(path, "Contents", "Resources"), { recursive: true });
  await fs.writeFile(join(path, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${bundleId}</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
<key>CFBundleExecutable</key><string>HCode</string>
</dict></plist>`);
  await fs.writeFile(join(path, "Contents", "MacOS", "HCode"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await fs.writeFile(join(path, "Contents", "Resources", "app.asar"), `app-${version}`);
  await fs.symlink("app.asar", join(path, "Contents", "Resources", "linked-resource"));
}

async function fixture() {
  const root = await fs.mkdtemp(join(tmpdir(), "hcode-install-test-"));
  temporaryRoots.push(root);
  const source = join(root, "build.noindex", "HCode.app");
  const target = join(root, "Applications", "HCode.app");
  const backupDirectory = join(root, "backups");
  await fs.mkdir(join(root, "Applications"));
  await makeApp(source, "2.0.0");
  return { source, target, backupDirectory, cacheDirectory: root, buildKey: "build-1", bundleId: BUNDLE_ID, version: "2.0.0" };
}

describe.skipIf(process.platform !== "darwin")("本机 App 安装", () => {
  it("新包缺少网络用途时在调用签名和替换之前失败", async () => {
    const options = await fixture();
    await expect(signLocalBuild({
      app: options.source, buildDirectory: dirname(options.source), bundleId: options.bundleId, version: options.version,
    })).rejects.toThrow("NSLocalNetworkUsageDescription");
    await expect(fs.stat(options.target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("允许包内链接，拒绝指向包外的主程序目录", async () => {
    const { source } = await fixture();
    const directory = dirname(source);
    await validateSigningScope(source, directory);
    const executables = join(source, "Contents", "MacOS");
    const external = join(directory, "external");
    await fs.rename(executables, external);
    await fs.symlink(external, executables);
    await expect(validateSigningScope(source, directory)).rejects.toThrow("包外");
  });

  it("缺少证书指纹时在处理二进制之前停止", async () => {
    const { source, bundleId, version } = await fixture();
    await executeFile("/usr/bin/plutil", [
      "-insert", "NSLocalNetworkUsageDescription", "-string", "测试局域网", join(source, "Contents/Info.plist"),
    ]);
    await expect(signLocalBuild({ app: source, buildDirectory: dirname(source), bundleId, version }))
      .rejects.toThrow("HCODE_SIGN_IDENTITY");
  });

  it("首次安装到固定目标，保留可执行权限和链接且不留下临时 App", async () => {
    const options = await fixture();
    const result = await installApp(options);
    expect(result.backup).toBeNull();
    expect(await fs.readFile(join(options.target, "Contents", "Resources", "app.asar"), "utf8")).toBe("app-2.0.0");
    expect((await fs.stat(join(options.target, "Contents", "MacOS", "HCode"))).mode & 0o777).toBe(0o755);
    expect(await fs.readlink(join(options.target, "Contents", "Resources", "linked-resource"))).toBe("app.asar");
    expect(await fs.readdir(join(options.target, ".."))).toEqual(["HCode.app"]);
  });

  it("覆盖安装前生成可还原 ZIP，正式目录仅保留新版", async () => {
    const options = await fixture();
    await makeApp(options.target, "1.0.0");
    const result = await installApp(options);
    const restored = join(options.backupDirectory, "restore.noindex");
    await executeFile("/usr/bin/ditto", ["-x", "-k", result.backup, restored]);
    expect(await fs.readFile(join(restored, "HCode.app", "Contents", "Resources", "app.asar"), "utf8")).toBe("app-1.0.0");
    expect(await fs.readlink(join(restored, "HCode.app", "Contents", "Resources", "linked-resource"))).toBe("app.asar");
    expect(await fs.readFile(join(options.target, "Contents", "Resources", "app.asar"), "utf8")).toBe("app-2.0.0");
    expect(await fs.readdir(join(options.target, ".."))).toEqual(["HCode.app"]);
  });

  it("同一次构建重新签名后不退出、不换包、不轮换备份，内容变化仍可安装", async () => {
    const options = { ...await fixture(), beforeReplace: vi.fn() };
    await makeApp(options.target, "1.0.0");
    const first = await installApp(options);
    await fs.appendFile(join(options.source, "Contents/MacOS/HCode"), "# 模拟再次签名");
    for (let repeat = 0; repeat < 3; repeat++) {
      expect(await installApp(options)).toMatchObject({ skipped: true, backup: null });
    }
    expect(options.beforeReplace).toHaveBeenCalledOnce();
    expect(await fs.readdir(options.backupDirectory)).toEqual([first.backup.split("/").at(-1)]);
    expect(await fs.readFile(join(options.target, "Contents/MacOS/HCode"), "utf8")).not.toContain("再次签名");
    await fs.writeFile(join(options.source, "Contents/Resources/app.asar"), "新功能");
    await installApp({ ...options, buildKey: "build-2" });
    expect(options.beforeReplace).toHaveBeenCalledTimes(2);
    expect(await fs.readFile(join(options.target, "Contents/Resources/app.asar"), "utf8")).toBe("新功能");
  });

  it("实际安装包已变更时不能仅凭上次记录跳过", async () => {
    const options = { ...await fixture(), beforeReplace: vi.fn() };
    await installApp(options);
    await fs.writeFile(join(options.target, "Contents/Resources/app.asar"), "不同内容");
    await installApp(options);
    expect(options.beforeReplace).toHaveBeenCalledTimes(2);
    expect(await fs.readFile(join(options.target, "Contents/Resources/app.asar"), "utf8")).toBe("app-2.0.0");
  });

  it("重复安装仅保留最近两份受管 ZIP，不清理其他备份", async () => {
    const options = await fixture();
    await makeApp(options.target, "1.0.0");
    await fs.mkdir(options.backupDirectory);
    await fs.writeFile(join(options.backupDirectory, "manual-backup.zip"), "保留");
    const backups = [];
    for (let index = 0; index < 3; index++) {
      await fs.writeFile(join(options.source, "Contents/Resources/app.asar"), "app-" + index);
      backups.push((await installApp({ ...options, buildKey: "build-" + index })).backup);
    }
    await expect(fs.stat(backups[0])).rejects.toMatchObject({ code: "ENOENT" });
    expect((await fs.readdir(options.backupDirectory)).sort()).toEqual([
      ...backups.slice(1).map(path => path.split("/").at(-1)), "manual-backup.zip",
    ].sort());
  });

  it("切换新版目录失败时自动恢复旧版，并清理本次暂存目录", async () => {
    const options = await fixture();
    await makeApp(options.target, "1.0.0");
    const rename = fs.rename.bind(fs);
    let injected = false;
    vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
      if (target === options.target && !injected) {
        injected = true;
        throw new Error("模拟文件系统拒绝切换");
      }
      return rename(source, target);
    });
    await expect(installApp(options)).rejects.toThrow("已恢复安装前状态");
    expect(await fs.readFile(join(options.target, "Contents", "Resources", "app.asar"), "utf8")).toBe("app-1.0.0");
    expect(await fs.readdir(join(options.target, ".."))).toEqual(["HCode.app"]);
  });

  it.each([false, true])("落盘内容损坏时恢复安装前状态，原来有应用：%s", async (existing) => {
    const options = await fixture();
    if (existing) await makeApp(options.target, "1.0.0");
    const rename = fs.rename.bind(fs);
    let injected = false;
    vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
      await rename(source, target);
      if (target !== options.target || injected) return;
      injected = true;
      await fs.writeFile(join(target, "Contents", "Resources", "app.asar"), "损坏内容");
    });
    await expect(installApp(options)).rejects.toThrow("已恢复安装前状态");
    if (existing) {
      expect(await fs.readFile(join(options.target, "Contents", "Resources", "app.asar"), "utf8")).toBe("app-1.0.0");
    } else {
      await expect(fs.stat(options.target)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("恢复也失败时保留旧应用目录和 ZIP，不销毁恢复材料", async () => {
    const options = await fixture();
    await makeApp(options.target, "1.0.0");
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementation(async (source, target) => {
      if (target === options.target) throw new Error("模拟目标目录持续不可写");
      return rename(source, target);
    });
    await expect(installApp(options)).rejects.toThrow("安装及恢复均失败");
    const directories = await fs.readdir(join(options.target, ".."));
    const recovery = directories.find(name => name.endsWith(".noindex"));
    expect(await fs.readFile(join(options.target, "..", recovery, "previous.app", "Contents", "Resources", "app.asar"), "utf8")).toBe("app-1.0.0");
    expect((await fs.readdir(options.backupDirectory)).filter(name => name.endsWith(".zip"))).toHaveLength(1);
  });

  it("备份目录不可用时保留旧版且清理暂存 App", async () => {
    const options = await fixture();
    await makeApp(options.target, "1.0.0");
    await fs.writeFile(options.backupDirectory, "不能作为目录");
    await expect(installApp(options)).rejects.toThrow();
    expect(await fs.readFile(join(options.target, "Contents", "Resources", "app.asar"), "utf8")).toBe("app-1.0.0");
    expect(await fs.readdir(join(options.target, ".."))).toEqual(["HCode.app"]);
  });

  it("应用退出失败时不替换旧版", async () => {
    const options = await fixture();
    await makeApp(options.target, "1.0.0");
    await expect(installApp({ ...options, beforeReplace: async () => { throw new Error("应用仍在运行"); } })).rejects.toThrow("应用仍在运行");
    expect(await fs.readFile(join(options.target, "Contents", "Resources", "app.asar"), "utf8")).toBe("app-1.0.0");
    expect(await fs.readdir(join(options.target, ".."))).toEqual(["HCode.app"]);
  });

  it("拒绝错误版本、错误应用标识和链接安装目标", async () => {
    const options = await fixture();
    await expect(installApp({ ...options, version: "9.0.0" })).rejects.toThrow("应用版本不匹配");
    await expect(installApp({ ...options, bundleId: "com.other.app" })).rejects.toThrow("应用标识不匹配");
    await fs.symlink(options.source, options.target);
    await expect(installApp(options)).rejects.toThrow("应用必须是实际目录");
    expect(await fs.readlink(options.target)).toBe(options.source);
  });
});
