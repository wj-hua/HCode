// 使用临时目录和真实宿主验证重启授权，不接入真实模型、用户配置或项目。
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { startLocalCli } from "./local.js";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { InferenceHost } from "../inference/host.js";
import { InvestigationHost } from "../investigations/host.js";
import { cliStartup } from "./startup.js";

const root = mkdtempSync("/tmp/hcode-start-");
const light = { source: "codex", selection: "test", effort: "low" };
const heavy = { source: "claude", model: "example", effort: "high", allowFix: true };
const cleanups: (() => void)[] = [];

function setup(path: string, supported = true) {
  const cli = {
    getStatus: async () => ({ kind: "codex" as const, found: true, path: "/usr/bin/false" }),
    listModels: vi.fn(async () => supported ? [{ label: "test", value: "test", efforts: ["low"] }] : []),
  };
  const analysis = new InferenceHost({ resolve() { throw Error("禁止调用 API"); } }, "/tmp",
    { codex: cli, claude: cli, env: () => ({}) });
  const runner = {
    ready: () => true, capabilities: vi.fn(async () => ({})), projectIdentity: vi.fn(), occupied: vi.fn(), run: vi.fn(),
  };
  const coding = new InvestigationHost(runner);
  const startup = cliStartup(path, analysis, coding);
  const close = () => { analysis.revoke(); coding.revoke(); };
  cleanups.push(close);
  return { ...startup, close, analysis, coding, runner, cli };
}
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => {
  for (const close of cleanups.splice(0)) close();
  for (const file of readdirSync(root)) rmSync(join(root, file), { recursive: true });
});

it("首次默认关闭，重启分开复验并轮换版本，修复和凭据不落盘，撤销后不复活", async () => {
  const first = setup(root);
  await first.restore();
  expect(first.analysis.status()).toBeNull();
  const grant = await first.light.enable(light);
  await first.heavy.enable(heavy);
  first.close();
  const saved = readdirSync(root).map(name => readFileSync(join(root, name), "utf8")).join("");
  expect(saved).not.toMatch(/allowFix|token|socket|revision|project/);
  const second = setup(root);
  await second.restore();
  expect(second.analysis.status()).toMatchObject(light);
  expect(second.analysis.status()?.revision).not.toBe(grant.revision);
  expect(second.coding.status()).toMatchObject({ ...heavy, allowFix: false });
  expect(second.runner.run).not.toHaveBeenCalled();
  second.light.revoke();
  second.close();
  const third = setup(root);
  await third.restore();
  expect(third.analysis.status()).toBeNull();
  expect(third.coding.status()?.allowFix).toBe(false);
});

it("某一来源失效不影响另一项，变更 CLI 路径后不恢复旧配置", async () => {
  const first = setup(root);
  await first.light.enable(light);
  await first.heavy.enable(heavy);
  first.close();
  const second = setup(root, false);
  await second.restore();
  expect(second.analysis.status()).toBeNull();
  expect(second.coding.status()).toMatchObject({ allowFix: false });
  second.invalidateCli("claude");
  expect(second.coding.status()).toBeNull();
  const third = setup(root);
  await third.restore();
  expect(third.coding.status()).toBeNull();
  expect(third.analysis.status()).toBeNull();
});

it("仅修复来源不保存，损坏的配置不会打开授权", async () => {
  const first = setup(root);
  first.runner.capabilities.mockResolvedValue({ allowDiagnose: false });
  await first.heavy.enable({ ...heavy, source: "agy" });
  await first.light.enable(light);
  first.close();
  const files = readdirSync(root);
  expect(files).toHaveLength(1);
  writeFileSync(join(root, files[0]!), "{");
  const second = setup(root);
  await second.restore();
  expect(second.analysis.status()).toBeNull();
  expect(second.coding.status()).toBeNull();
});

it("恢复校验途中撤销，迟到结果不可重新授权", async () => {
  const first = setup(root);
  await first.light.enable(light);
  first.close();
  const second = setup(root);
  const restoring = second.restore();
  second.light.revoke();
  await restoring;
  expect(second.analysis.status()).toBeNull();
  expect(readdirSync(root)).toHaveLength(0);
});

it("退出中止恢复时保留意图，更新相同渠道后才取消恢复", async () => {
  const first = setup(root);
  const config = { ...heavy, source: "api", model: "team/demo" };
  await first.heavy.enable(config);
  first.shutdown();
  const second = setup(root);
  const pending = second.restore();
  second.shutdown();
  await pending;
  const third = setup(root);
  await third.restore();
  third.invalidateChannel("other");
  expect(third.coding.status()).toMatchObject({ source: "api", model: "team/demo", allowFix: false });
  third.invalidateChannel("team");
  expect(third.coding.status()).toBeNull();
  expect(readdirSync(root)).toHaveLength(0);
});

it("写入失败时关闭刚启用的宿主，不能向设置页返回成功", async () => {
  const current = setup(join(root, "missing"));
  await expect(current.light.enable(light)).rejects.toThrow("无法保存");
  expect(current.analysis.status()).toBeNull();
});

it("CLI 启动时首次查询等待桌面恢复，回读模型强度及只读权限", async () => {
  const first = setup(root);
  await first.light.enable(light);
  await first.heavy.enable(heavy);
  first.shutdown();
  const second = setup(root);
  const server = await startLocalCli(root, "test", second.analysis, second.coding, false, second);
  cleanups.push(server.close);
  const status = promisify(execFile)(process.execPath, ["scripts/hcode.mjs", "status", "--json"], { env: { HOME: root } });
  await second.restore();
  const { stdout } = await status;
  expect(JSON.parse(stdout)).toEqual({
    version: 1, ok: true, desktopVersion: "test",
    analysis: { source: "codex", model: "test", effort: "low" },
    coding: { source: "claude", model: "example", effort: "high", allowDiagnose: true, allowFix: false },
  });
  expect(second.runner.run).not.toHaveBeenCalled();
});
