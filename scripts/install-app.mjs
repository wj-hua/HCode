// 本机安装 CLI：复用生产构建，在不索引的临时目录打包，最后调用经过校验的替换事务。
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import builderConfig from "../electron-builder.config.cjs";
import { bundleDigest, pathStatus, validateBundle } from "./install-app/bundle.mjs";
import { launchExternalInstaller } from "./install-app/external.mjs";
import { installApp } from "./install-app/install.mjs";
import { assertInstallerOrigin, quitInstalledApp, relaunchInstalledApp, withInstallerLock } from "./install-app/runtime.mjs";
import { buildFingerprint, resolveSigningIdentity, signLocalBuild } from "./install-app/signing.mjs";

const PROJECT_ROOT = fileURLToPath(new URL("..", import.meta.url));
const APP_NAME = `${builderConfig.productName}.app`;
const INSTALL_TARGET = join("/Applications", APP_NAME);
const CACHE_DIRECTORY = join(homedir(), "Library", "Caches", "HCode-installer.noindex");
const BACKUP_DIRECTORY = join(homedir(), "Library", "Application Support", "HCode-install-backups");
const USAGE = `用法：pnpm install:app [--external] [--verify-only]
      pnpm install:app --relaunch | --help

默认在独立终端构建 ARM64 App，备份后正常退出旧版并替换 ${INSTALL_TARGET}。
每个外部任务只执行一次。上次构建与当前安装均匹配时跳过备份、替换和重启。
--external     交给独立的 macOS 终端执行，安装成功后重新打开应用。可搭配 --verify-only。
--relaunch     在当前系统终端安装并重新打开应用，仅用于正式安装。
--verify-only  只构建及校验安装包，随后清理临时产物，不退出或替换正式应用。
--help         显示帮助，不执行构建或安装。

首次本机签名请设置 HCODE_SIGN_IDENTITY 为 Apple Development 证书的完整 40 位指纹。
后续默认沿用已安装 HCode 的有效开发签名。

压缩备份：${BACKUP_DIRECTORY}（成功安装后最多保留最近 2 份）
从 HCode 内发起更新请使用 --external。正式安装会正常退出 HCode。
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
    const buildKey = await buildFingerprint(source, identity);
    await signLocalBuild({
      app: source, buildDirectory, bundleId: builderConfig.appId, version: packageInfo.version, identity,
    });
    console.log("[install:app] 本地网络用途、主程序 UUID 和 Apple Development 签名校验通过。");
    if (verifyOnly) {
      console.log(`[install:app] 构建标识：${buildKey}。构建校验通过：${packageInfo.version}，内容 SHA-256：${await bundleDigest(source)}`);
      return;
    }
    console.log(`[install:app] 核对安装记录和目标 ${INSTALL_TARGET}…`);
    const result = await installApp({
      source, target: INSTALL_TARGET, backupDirectory: BACKUP_DIRECTORY, cacheDirectory: CACHE_DIRECTORY, buildKey,
      bundleId: builderConfig.appId, version: packageInfo.version,
      beforeReplace: () => quitInstalledApp(INSTALL_TARGET),
    });
    if (result.skipped) {
      console.log("[install:app] 该构建已安装且文件一致，已跳过备份、替换和重启。");
      return result;
    }
    console.log(`[install:app] 已安装 ${result.version}：${INSTALL_TARGET}`);
    if (result.backup) console.log(`[install:app] 旧版压缩备份：${result.backup}`);
    return result;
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
  const verifyOnly = args.includes("--verify-only");
  const external = args.includes("--external");
  const relaunch = args.includes("--relaunch");
  const options = [verifyOnly, external, relaunch].filter(Boolean);
  if (options.length !== args.length || (relaunch && args.length !== 1)) throw new Error(`不支持的参数。\n${USAGE}`);
  if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("本机安装目前仅支持 macOS Apple Silicon（ARM64）。");
  if (!verifyOnly || external) await assertInstallerOrigin(INSTALL_TARGET, external);
  if (external) {
    const job = await launchExternalInstaller({ projectRoot: PROJECT_ROOT, cacheDirectory: CACHE_DIRECTORY, verifyOnly });
    console.log(`[install:app] 已请求系统终端执行，尚未确认完成。请查看 ${job}/install.log 和 exit-code。`);
    return;
  }
  if (!verifyOnly && await pathStatus(INSTALL_TARGET)) await validateBundle(INSTALL_TARGET, builderConfig.appId);
  const outcome = await withInstallerLock(CACHE_DIRECTORY, async () => {
    const result = await buildAndInstall(verifyOnly);
    if (result?.skipped) return result;
    // 保持安装锁直到重新启动核验结束，避免检查到另一个工作区刚替换的包。
    if (relaunch) {
      const pid = await relaunchInstalledApp(INSTALL_TARGET);
      console.log(`[install:app] 已确认新版运行，PID ${pid}。`);
    }
  });
  if (relaunch || outcome?.skipped) return;
  console.log(verifyOnly ? "[install:app] 临时产物已清理，正式应用未改动。" : "[install:app] 临时产物已清理，可从“应用程序”打开 HCode。");
}

main().catch(error => {
  console.error("[install:app] 失败：", error);
  process.exitCode = 1;
});
