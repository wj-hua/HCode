// 只处理新打包、尚未签名的 ARM64 Electron 主程序副本。macOS 可能按构建 UUID 归属网络权限。
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";

const executeFile = promisify(execFile);
// mach-o/loader.h 的 uuid_command，小端 LC_UUID (0x1b) 和 cmdsize (24)。
const UUID_HEADER = Buffer.from([0x1b, 0, 0, 0, 24, 0, 0, 0]);

/** 使用系统工具确认是单架构 arm64，未知格式或多架构包必须单独适配。 */
export async function readBuildUUID(binary) {
  const { stdout } = await executeFile("/usr/bin/dwarfdump", ["--uuid", binary]);
  const match = /^UUID: ([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}) \(arm64\) .+$/i.exec(stdout.trim());
  if (!match) throw new Error("主程序必须是带唯一构建 UUID 的 ARM64 可执行文件");
  return Buffer.from(match[1].replaceAll("-", ""), "hex");
}

/** 从原版 Electron 的构建 UUID 和应用标识派生稳定的 UUIDv8，签名后再独立回读。 */
export async function prepareBuildUUID(binary, bundleId) {
  const status = await lstat(binary);
  if (!status.isFile() || status.nlink !== 1) throw new Error("主程序必须是独立的打包副本");
  const original = await readBuildUUID(binary);
  const image = await readFile(binary);
  const command = Buffer.concat([UUID_HEADER, original]);
  const offset = image.indexOf(command);
  if (offset < 0 || image.lastIndexOf(command) !== offset) throw new Error("无法唯一定位主程序 LC_UUID");

  const uuid = createHash("sha256").update(bundleId).update(original).digest().subarray(0, 16);
  uuid[6] = (uuid[6] & 0x0f) | 0x80;
  uuid[8] = (uuid[8] & 0x3f) | 0x80;
  uuid.copy(image, offset + UUID_HEADER.length);
  await writeFile(binary, image);
  return uuid;
}
