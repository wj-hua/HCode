// HCode 本机安装包的 Apple Development 签名。只对新构建生效，不改旧版、钥匙串或系统权限。
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { signAsync } from "@electron/osx-sign";
import { bundleDigest, pathStatus, validateBundle, validateSigningScope } from "./bundle.mjs";
import { prepareBuildUUID, readBuildUUID } from "./build-uuid.mjs";

const executeFile = promisify(execFile);
const SELECT_IDENTITY = "请用 HCODE_SIGN_IDENTITY 指定钥匙串中有效 Apple Development 证书的完整 40 位指纹";
// 这些文件由外层资源封印保护。逐一签署会在数据文件上增加扩展属性，并为每一份语言资源调用钥匙串。
const DATA_FILES = [/\.(?:asar|pak|nib|dat|bin|icns)$/i, /\/node-pty\/prebuilds\/win32-[^/]+\//];

/** 同名证书可属于不同团队。只按显式指纹或旧版本唯一匹配的名称筛选，后者还需核验原签名。 */
export function selectIdentity(list, requested, previousName) {
  const entries = [...list.matchAll(/^\s*\d+\)\s+([\da-f]{40})\s+"(Apple Development: [^"\n]+)"\s*$/gim)];
  const matching = entries.filter(([, fingerprint, name]) => requested === undefined
    ? name === previousName
    : fingerprint.toUpperCase() === requested.toUpperCase());
  if (matching.length !== 1) throw new Error(SELECT_IDENTITY);
  return matching[0][1].toUpperCase();
}

/** 除了签名完整性，还要匹配应用标识和选定的叶证书，防止误用 Electron 或临时签名。 */
async function verifyIdentity(app, bundleId, identity) {
  const requirement = `identifier "${bundleId}" and ${certificateRequirement(identity)}`;
  await executeFile("/usr/bin/codesign", ["--verify", "--strict", `-R=${requirement}`, app]);
}

function certificateRequirement(identity) {
  return `anchor apple generic and certificate leaf = H"${identity}"`;
}

/** 解包目录被当作资源封印，单独核验运行时会执行或加载的本机代码。 */
async function verifyNativeCode(app, identity) {
  const unpacked = join(app, "Contents", "Resources", "app.asar.unpacked");
  const terminal = join(unpacked, "node_modules", "node-pty", "prebuilds", "darwin-arm64");
  await executeFile("/usr/bin/codesign", [
    "--verify", "--strict", `-R=${certificateRequirement(identity)}`,
    join(unpacked, "out/native/hcode-direct"), join(unpacked, "out/native/validation-fork-only.dylib"),
    join(terminal, "pty.node"), join(terminal, "spawn-helper"),
  ]);
}

/** 首次签名显式指定，后续仅在证书和已安装 HCode 签名均能核实时复用。 */
export async function resolveSigningIdentity(target, bundleId, requested) {
  const { stdout } = await executeFile("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"]);
  if (requested !== undefined) return selectIdentity(stdout, requested);
  if (!(await pathStatus(target))) throw new Error(SELECT_IDENTITY);
  const { stderr } = await executeFile("/usr/bin/codesign", ["--display", "--verbose=2", target]);
  const name = /^Authority=(.+)$/m.exec(stderr)?.[1];
  const identity = selectIdentity(stdout, undefined, name);
  await verifyIdentity(target, bundleId, identity);
  return identity;
}

/** 覆盖签名库的宽泛设备权限默认值。仅 Electron 进程需要 V8 的 JIT 能力。 */
async function signingOptions(buildDirectory) {
  const jit = join(buildDirectory, "jit.plist");
  const empty = join(buildDirectory, "empty.plist");
  const plist = keys => `<?xml version="1.0"?><plist version="1.0"><dict>${keys}</dict></plist>`;
  await writeFile(jit, plist("<key>com.apple.security.cs.allow-jit</key><true/>"), { flag: "wx" });
  await writeFile(empty, plist(""), { flag: "wx" });
  return file => ({ timestamp: "none", entitlements: file.endsWith(".app") ? jit : empty });
}

/** 同一应用重复签名的二进制可能不同。签名前对完整包、证书选择和签名规则取摘要。
 * 仅保留合并后的摘要，更新签名权限或构建 UUID 规则也会触发新安装。
 */
export async function buildFingerprint(app, identity) {
  const hash = createHash("sha256");
  hash.update(await bundleDigest(app));
  hash.update(identity);
  hash.update(await readFile(new URL(import.meta.url)));
  hash.update(await readFile(new URL("./build-uuid.mjs", import.meta.url)));
  return hash.digest("hex");
}

/** 在安装事务开始前完成用途、构建 UUID、嵌套代码、主程序签名和开发证书的核验。 */
export async function signLocalBuild({ app, buildDirectory, bundleId, version, identity }) {
  await validateSigningScope(app, buildDirectory);
  const { executable, localNetworkUsage } = await validateBundle(app, bundleId, version);
  if (typeof localNetworkUsage !== "string" || !localNetworkUsage.trim()) {
    throw new Error("新安装包缺少本地网络用途说明 NSLocalNetworkUsageDescription");
  }
  // 未传 identity 时签名库会自行选择证书，必须在任何写入之前拒绝。
  if (!/^[A-F0-9]{40}$/.test(identity)) throw new Error(SELECT_IDENTITY);
  const binary = join(app, "Contents", "MacOS", executable);
  const uuid = await prepareBuildUUID(binary, bundleId);
  await signAsync({
    app, identity, platform: "darwin", type: "development", strictVerify: true,
    // 上游已核验完整指纹，避免库按名称搜索后自动使用第一张同名证书。
    identityValidation: false, preAutoEntitlements: false, preEmbedProvisioningProfile: false,
    // osx-sign 1.3.3 归一化 ignore 时会丢弃数组，传入单个判断函数。
    ignore: file => DATA_FILES.some(pattern => pattern.test(file)),
    optionsForFile: await signingOptions(buildDirectory),
  });
  await verifyIdentity(app, bundleId, identity);
  await verifyNativeCode(app, identity);
  if (!uuid.equals(await readBuildUUID(binary))) throw new Error("签名后主程序构建 UUID 不匹配");
}
