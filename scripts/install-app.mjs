// 本机安装 CLI：复用生产构建，在不索引的临时目录打包，最后调用经过校验的替换事务。
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import builderConfig from "../electron-builder.config.cjs";
import { bundleDigest, pathStatus, validateBundle } from "./install-app/bundle.mjs";
import { installApp } from "./install-app/install.mjs";
import { assertExternalInstaller, quitInstalledApp, withInstallerLock } from "./install-app/runtime.mjs";
import { resolveSigningIdentity, signLocalBuild } from "./install-app/signing.mjs";

const PROJECT_ROOT = fileURLToPath(new URL("..", import.meta.url));
const APP_NAME = `${builderConfig.productName}.app`;
const INSTALL_TARGET = join("/Applications", APP_NAME);
const CACHE_DIRECTORY = join(homedir(), "Library", "Caches", "HCode-installer.noindex");
const BACKUP_DIRECTORY = join(homedir(), "Library", "Application Support", "HCode-install-backups");
const USAGE = `用法：pnpm install:app [--verify-only | --help]

默认：构建 ARM64 App，正常退出旧版，压缩备份并替换 ${INSTALL_TARGET}。
--verify-only  只构建及校验安装包，随后清理临时产物，不退出或替换正式应用。
--help         显示帮助，不执行构建或安装。

首次本机签名请设置 HCODE_SIGN_IDENTITY 为 Apple Development 证书的完整 40 位指纹。
后续默认沿用已安装 HCode 的有效开发签名。

压缩备份：${BACKUP_DIRECTORY}（成功安装后最多保留最近 2 份）
请在 HCode 之外的终端执行正式安装；安装会正常退出 HCode。
旧的散落 App 副本和用户会话数据不会被清理。`;

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: PROJECT_ROOT, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} 执行失败（${signal ?? code}）`));
    });
  });
}

/** 构建输出每次独立且位于 .noindex 内，正常失败和成功都会清理本次 App 副本。 */
async function buildAndInstall(verifyOnly) {
  const buildDirectory = await fs.mkdtemp(join(CACHE_DIRECTORY, "build-"));
  try {
    const packageInfo = JSON.parse(await fs.readFile(join(PROJECT_ROOT, "package.json"), "utf8"));
    const identity = await resolveSigningIdentity(INSTALL_TARGET, builderConfig.appId, process.env.HCODE_SIGN_IDENTITY);
    console.log("[install:app] 构建并打包 ARM64 应用…");
    await run("pnpm", ["build"]);
    await run("pnpm", ["exec", "electron-builder", "--config", "electron-builder.config.cjs", "--mac", "--arm64", "--dir", "--publish", "never", `--config.directories.output=${buildDirectory}`]);
    const source = join(buildDirectory, "mac-arm64", APP_NAME);
    await signLocalBuild({
      app: source, buildDirectory, bundleId: builderConfig.appId, version: packageInfo.version, identity,
    });
    console.log("[install:app] 本地网络用途、主程序 UUID 和 Apple Development 签名校验通过。");
    if (verifyOnly) {
      console.log(`[install:app] 构建校验通过：${packageInfo.version}，内容 SHA-256：${await bundleDigest(source)}`);
      return;
    }
    console.log(`[install:app] 校验、备份并替换 ${INSTALL_TARGET}…`);
    const result = await installApp({
      source, target: INSTALL_TARGET, backupDirectory: BACKUP_DIRECTORY,
      bundleId: builderConfig.appId, version: packageInfo.version,
      beforeReplace: () => quitInstalledApp(INSTALL_TARGET),
    });
    console.log(`[install:app] 已安装 ${result.version}：${INSTALL_TARGET}`);
    if (result.backup) console.log(`[install:app] 旧版压缩备份：${result.backup}`);
  } finally {
    await fs.rm(buildDirectory, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    console.log(USAGE);
    return;
  }
  if (args.length > 1 || (args.length === 1 && args[0] !== "--verify-only")) throw new Error(`不支持的参数。\n${USAGE}`);
  if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("本机安装目前仅支持 macOS Apple Silicon（ARM64）。");
  const verifyOnly = args[0] === "--verify-only";
  if (!verifyOnly) {
    await assertExternalInstaller(INSTALL_TARGET);
    if (await pathStatus(INSTALL_TARGET)) await validateBundle(INSTALL_TARGET, builderConfig.appId);
  }
  await withInstallerLock(CACHE_DIRECTORY, () => buildAndInstall(verifyOnly));
  console.log(verifyOnly ? "[install:app] 临时产物已清理，正式应用未改动。" : "[install:app] 临时产物已清理，可从“应用程序”打开 HCode。");
}

main().catch(error => {
  console.error("[install:app] 失败：", error);
  process.exitCode = 1;
});
