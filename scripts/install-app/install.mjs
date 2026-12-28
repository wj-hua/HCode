// 安装事务：先在目标卷内复制和校验 App，再切换目录；只管理本次暂存目录。
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { bundleDigest, pathStatus, validateBundle, verifyBundle } from "./bundle.mjs";

const executeFile = promisify(execFile);
const BACKUP_LIMIT = 2;
const RECEIPT_NAME = "last-install.json";
const MANAGED_BACKUP = /^HCode-\d{13}-[0-9a-f-]{36}\.zip$/;

/** 只在完整归档通过 CRC 检查后公布 ZIP 路径，不留下可被搜索的备份 App。 */
async function backupApp(target, backupDirectory) {
  await fs.mkdir(backupDirectory, { recursive: true });
  if (!(await fs.lstat(backupDirectory)).isDirectory()) throw new Error(`备份目录不能是链接：${backupDirectory}`);
  const archive = join(backupDirectory, `HCode-${Date.now()}-${randomUUID()}.zip`);
  const partial = `${archive}.partial`;
  try {
    await executeFile("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", target, partial]);
    await executeFile("/usr/bin/unzip", ["-tq", partial]);
    await fs.rename(partial, archive);
    return archive;
  } finally {
    await fs.rm(partial, { force: true });
  }
}

/** 仅轮换本工具命名的普通 ZIP 文件；安装失败时不删任何已有备份。 */
async function pruneBackups(backupDirectory) {
  const entries = await fs.readdir(backupDirectory, { withFileTypes: true });
  const names = entries.filter(entry => entry.isFile() && MANAGED_BACKUP.test(entry.name)).map(entry => entry.name).sort().reverse();
  for (const name of names.slice(BACKUP_LIMIT)) await fs.unlink(join(backupDirectory, name));
}

/** 安装锁只防并发。顺序重跑还要核对上次构建和实际安装目录，避免跳过手动回退后的更新。 */
async function alreadyInstalled(receipt, buildKey, target) {
  const status = await pathStatus(receipt);
  if (!status) return false;
  if (!status.isFile()) throw new Error(`安装记录必须是普通文件：${receipt}`);
  const previous = JSON.parse(await fs.readFile(receipt, "utf8"));
  if (!previous?.buildKey || !previous?.installedDigest) throw new Error(`安装记录不完整：${receipt}`);
  return previous.buildKey === buildKey && previous.installedDigest === await bundleDigest(target);
}

/** 只记录落盘校验通过的结果。记录写入失败时应用已被替换，保留包括旧版本在内的所有备份。 */
async function recordInstallation(receipt, buildKey, installedDigest) {
  const temporary = receipt + "." + randomUUID();
  try {
    await fs.writeFile(temporary, JSON.stringify({ buildKey, installedDigest }), { flag: "wx", mode: 0o600 });
    await fs.rename(temporary, receipt);
  } catch (error) {
    throw new Error("新版已安装，但保存安装记录失败，请先核对安装情况，不要自动重试。", { cause: error });
  }
}

/** 安装已构建的 App；目标目录由 CLI 固定，测试使用隔离目录。 */
export async function installApp({ source, target, backupDirectory, cacheDirectory, buildKey, bundleId, version, beforeReplace = async () => {} }) {
  await validateBundle(source, bundleId, version);
  const receipt = join(cacheDirectory, RECEIPT_NAME);
  if (await pathStatus(target)) {
    await validateBundle(target, bundleId);
    if (await alreadyInstalled(receipt, buildKey, target)) return { skipped: true, backup: null, version };
  }
  const expectedDigest = await bundleDigest(source);
  const staging = join(dirname(target), `.hcode-install-${randomUUID()}.noindex`);
  await fs.mkdir(staging, { mode: 0o700 });
  const candidate = join(staging, "HCode.app");
  const previous = join(staging, "previous.app");
  let preserveStaging = false;
  let backup = null;
  try {
    await executeFile("/usr/bin/ditto", [source, candidate]);
    await verifyBundle(candidate, bundleId, version, expectedDigest);
    const existing = await pathStatus(target);
    if (existing) {
      await validateBundle(target, bundleId);
      backup = await backupApp(target, backupDirectory);
    }
    await beforeReplace();
    if (existing) await fs.rename(target, previous);
    let installed = false;
    try {
      await fs.rename(candidate, target);
      installed = true;
      await verifyBundle(target, bundleId, version, expectedDigest);
    } catch (error) {
      // 只补偿已执行的目录切换；恢复失败时保留现场与 ZIP，不能在 finally 中删除旧版。
      try {
        if (installed) await fs.rename(target, candidate);
        if (existing) await fs.rename(previous, target);
      } catch (recoveryError) {
        preserveStaging = true;
        throw new AggregateError([error, recoveryError], `安装及恢复均失败，请保留恢复目录 ${staging}；压缩备份：${backup ?? "首次安装，无旧版"}`);
      }
      throw new Error("安装失败，已恢复安装前状态", { cause: error });
    }
  } finally {
    if (!preserveStaging) await fs.rm(staging, { recursive: true, force: true });
  }
  await recordInstallation(receipt, buildKey, expectedDigest);
  if (backup) {
    try {
      await pruneBackups(backupDirectory);
    } catch (error) {
      throw new Error(`新版已安装，但旧备份清理失败：${backupDirectory}`, { cause: error });
    }
  }
  return { backup, version };
}
