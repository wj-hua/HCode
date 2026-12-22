// 本机签名回归仅使用虚构的钥匙串输出和 Electron 主程序副本，不请求真实私钥。
import { copyFile, link, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import config from "../../electron-builder.config.cjs";
import { prepareBuildUUID, readBuildUUID } from "./build-uuid.mjs";
import { selectIdentity } from "./signing.mjs";

const first = "A".repeat(40);
const second = "B".repeat(40);
const distribution = "C".repeat(40);
const identities = `  1) ${first} "Apple Development: Local (ONE)"
  2) ${second} "Apple Development: Local (ONE)"
  3) ${distribution} "Apple Distribution: Local (ONE)"
     3 valid identities found`;

it("打包配置向用户说明 HCode 本地网络用途", () => {
  expect(config.mac.extendInfo?.NSLocalNetworkUsageDescription).toMatch(/局域网/);
});

it("按完整指纹选择开发证书，不按证书顺序或重名选取", () => {
  expect(selectIdentity(identities, second.toLowerCase())).toBe(second);
  for (const invalid of ["-", "Local", first.slice(0, 8), "F".repeat(40), distribution]) {
    expect(() => selectIdentity(identities, invalid)).toThrow(/HCODE_SIGN_IDENTITY/);
  }
  expect(() => selectIdentity(identities, undefined, "Apple Development: Local (ONE)")).toThrow(/HCODE_SIGN_IDENTITY/);
});

it("未指定时仅接受已安装版本对应的唯一开发身份", () => {
  const single = identities.split("\n")[0];
  expect(selectIdentity(single, undefined, "Apple Development: Local (ONE)")).toBe(first);
  expect(() => selectIdentity(single, undefined)).toThrow(/HCODE_SIGN_IDENTITY/);
  expect(() => selectIdentity(single, undefined, "Apple Development: Other (TWO)")).toThrow(/HCODE_SIGN_IDENTITY/);
});

describe.skipIf(process.platform !== "darwin" || process.arch !== "arm64")("本机主程序构建 UUID", () => {
  const electron = fileURLToPath(new URL("../../node_modules/electron/dist/Electron.app/Contents/MacOS/Electron", import.meta.url));
  const temporaryRoots = [];
  afterEach(async () => {
    await Promise.all(temporaryRoots.splice(0).map(root => rm(root, { recursive: true, force: true })));
  });

  it("相同输入构建结果稳定，换应用后不同，只改 UUID 字段", async () => {
    const root = await mkdtemp(join(tmpdir(), "hcode-uuid-"));
    temporaryRoots.push(root);
    const binary = join(root, "HCode");
    const original = await readFile(electron);
    async function build(bundleId) {
      await copyFile(electron, binary);
      const expected = await prepareBuildUUID(binary, bundleId);
      expect(await readBuildUUID(binary)).toEqual(expected);
      return readFile(binary);
    }
    const result = await build(config.appId);
    const changes = [...result.keys()].filter(index => result[index] !== original[index]);
    expect(changes.length).toBeGreaterThan(0);
    expect(changes.at(-1) - changes[0]).toBeLessThan(16);
    expect(result.equals(await build(config.appId))).toBe(true);
    expect(result.equals(await build("com.example.other"))).toBe(false);
  });

  it("无法识别的二进制中止打包，保留原文件", async () => {
    const root = await mkdtemp(join(tmpdir(), "hcode-uuid-"));
    temporaryRoots.push(root);
    const binary = join(root, "HCode");
    await writeFile(binary, "invalid");
    await expect(prepareBuildUUID(binary, config.appId)).rejects.toThrow();
    expect(await readFile(binary, "utf8")).toBe("invalid");
  });

  it("拒绝与原程序共享文件的打包副本", async () => {
    const root = await mkdtemp(join(tmpdir(), "hcode-uuid-"));
    temporaryRoots.push(root);
    const original = join(root, "Electron");
    const binary = join(root, "HCode");
    await copyFile(electron, original);
    await link(original, binary);
    await expect(prepareBuildUUID(binary, config.appId)).rejects.toThrow("独立的打包副本");
    expect((await readFile(original)).equals(await readFile(electron))).toBe(true);
  });
});
