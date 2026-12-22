// 校验本机构建的 Electron App 身份与内容；不启动应用，也不读取应用用户资料。
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";

const executeFile = promisify(execFile);
const EXECUTABLE_PERMISSION = 0o111;
const FILE_MODE_MASK = 0o777;

/** 缺失路径返回 null，权限等其他文件系统错误必须交给调用方处理。 */
export async function pathStatus(path) {
  try {
    return await fs.lstat(path);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/** 验证包标识、版本及必要文件；拒绝链接目标，避免覆盖未知应用。 */
export async function validateBundle(path, bundleId, expectedVersion) {
  const status = await pathStatus(path);
  if (!status?.isDirectory()) throw new Error(`应用必须是实际目录：${path}`);
  const { stdout } = await executeFile("/usr/bin/plutil", ["-convert", "json", "-o", "-", join(path, "Contents", "Info.plist")]);
  const info = JSON.parse(stdout);
  if (info.CFBundleIdentifier !== bundleId) throw new Error(`应用标识不匹配：${path}`);
  const version = info.CFBundleShortVersionString;
  if (typeof version !== "string" || !version || (expectedVersion && version !== expectedVersion)) {
    throw new Error(`应用版本不匹配：${path}（实际 ${version}，预期 ${expectedVersion ?? "有效版本"}）`);
  }
  const executable = info.CFBundleExecutable;
  if (typeof executable !== "string" || !executable || basename(executable) !== executable) {
    throw new Error(`无效的应用启动文件：${path}`);
  }
  const binary = await fs.stat(join(path, "Contents", "MacOS", executable));
  const archive = await fs.stat(join(path, "Contents", "Resources", "app.asar"));
  if (!binary.isFile() || !binary.size || !(binary.mode & EXECUTABLE_PERMISSION) || !archive.isFile() || !archive.size) {
    throw new Error(`应用缺少有效的可执行文件或 app.asar：${path}`);
  }
  return { version, executable, localNetworkUsage: info.NSLocalNetworkUsageDescription };
}

/** 签名库会跟随目录链接。先检查实际目标，只允许临时构建中同一 App 内的链接（如 Framework 版本）。 */
export async function validateSigningScope(app, buildDirectory) {
  const root = await fs.realpath(app);
  const buildRoot = await fs.realpath(buildDirectory);
  if (!root.startsWith(`${buildRoot}/`) || !(await fs.lstat(app)).isDirectory()) {
    throw new Error("只能签名构建目录内的应用副本");
  }
  async function visit(directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await visit(path);
      if (!entry.isSymbolicLink()) continue;
      const target = await fs.realpath(path);
      if (!target.startsWith(`${root}/`)) throw new Error(`签名链接指向包外：${path}`);
      if (directory === target || directory.startsWith(`${target}/`)) throw new Error(`签名链接指向上级目录：${path}`);
    }
  }
  await visit(root);
}

/** 比较复制前后的完整文件内容、权限及链接；不跟随包内符号链接。 */
export async function bundleDigest(root) {
  const digest = createHash("sha256");
  async function visit(relativePath) {
    const path = join(root, relativePath);
    const status = await fs.lstat(path);
    digest.update(JSON.stringify([relativePath, status.mode & FILE_MODE_MASK]));
    if (status.isSymbolicLink()) {
      digest.update(JSON.stringify(["link", await fs.readlink(path)]));
      return;
    }
    if (status.isDirectory()) {
      digest.update("directory");
      for (const name of (await fs.readdir(path)).sort()) await visit(join(relativePath, name));
      return;
    }
    if (!status.isFile()) throw new Error(`应用包含不支持的文件类型：${path}`);
    const fileDigest = createHash("sha256");
    for await (const chunk of createReadStream(path)) fileDigest.update(chunk);
    digest.update(JSON.stringify(["file", fileDigest.digest("hex")]));
  }
  await visit("");
  return digest.digest("hex");
}

/** 复制或落盘后同时核验包身份与内容，失败不得宣称安装成功。 */
export async function verifyBundle(path, bundleId, version, expectedDigest) {
  await validateBundle(path, bundleId, version);
  if (await bundleDigest(path) !== expectedDigest) throw new Error(`应用文件校验不一致：${path}`);
}
