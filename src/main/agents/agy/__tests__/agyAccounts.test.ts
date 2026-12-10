import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgyAccountLedger, conversationOwnersInLog, readAgyLoginAccount, sameAgyAccount } from "../agyAccounts.js";

const CONV_A = "c7ce82a7-2bbb-4b0c-bc54-895f921f2b28";
const CONV_B = "33f2a770-a6d0-4e7d-bb6c-1016e91a8da5";

describe("agy 账号归属", () => {
  let root: string;
  let cliDir: string;
  let ledgerPath: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "agy-accounts-"));
    cliDir = join(root, "antigravity-cli");
    mkdirSync(join(cliDir, "log"), { recursive: true });
    ledgerPath = join(root, "userData", "agy-accounts.json");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const writeLog = (name: string, text: string) => writeFileSync(join(cliDir, "log", name), text);

  it("从 Token 文件读出当前登录账号，不存在时为空，损坏时报错", async () => {
    await expect(readAgyLoginAccount(cliDir)).resolves.toBeUndefined();
    writeFileSync(join(cliDir, "antigravity-oauth-token"), JSON.stringify({ token: { access_token: "secret" }, id_token_email: " new@example.com " }));
    await expect(readAgyLoginAccount(cliDir)).resolves.toBe("new@example.com");
    writeFileSync(join(cliDir, "antigravity-oauth-token"), "{broken");
    await expect(readAgyLoginAccount(cliDir)).rejects.toThrow();
  });

  it("日志里的会话归属取创建它时已登录的账号", () => {
    const owners = conversationOwnersInLog([
      "server.go:1368] Created conversation 00000000-0000-0000-0000-000000000000",
      "server_oauth.go:258] OAuth: authenticated successfully as a@example.com",
      `server.go:1368] Created conversation ${CONV_A} (backend=X)`,
      "server_oauth.go:258] OAuth: authenticated successfully as b@example.com",
      `server.go:1368] Created conversation ${CONV_B} (backend=X)`,
    ].join("\n"));
    expect([...owners]).toEqual([[CONV_A, "a@example.com"], [CONV_B, "b@example.com"]]);
  });

  it("账本缺记录时从日志回填并落盘，最早的日志决定归属", async () => {
    writeLog("acp-server-20261209_051910-4242.log", `authenticated successfully as first@example.com\nCreated conversation ${CONV_A}\n`);
    writeLog("cli-20261209_181950.log", `authenticated successfully as later@example.com\nCreated conversation ${CONV_A}\n`);
    const ledger = new AgyAccountLedger(ledgerPath, cliDir);

    await expect(ledger.ownerOf(CONV_A)).resolves.toBe("first@example.com");
    await expect(ledger.ownerOf(CONV_B)).resolves.toBeUndefined();
    expect(JSON.parse(readFileSync(ledgerPath, "utf8"))).toEqual({ [CONV_A]: "first@example.com" });
  });

  it("归属一经记录不被后续账号覆盖，重新打开账本仍然有效", async () => {
    const ledger = new AgyAccountLedger(ledgerPath, cliDir);
    ledger.record(CONV_A, "owner@example.com");
    ledger.record(CONV_A, "other@example.com");
    await expect(new AgyAccountLedger(ledgerPath, cliDir).ownerOf(CONV_A)).resolves.toBe("owner@example.com");
  });

  it("账本文件损坏时在使用时明确报错", async () => {
    mkdirSync(join(root, "userData"), { recursive: true });
    writeFileSync(ledgerPath, "{broken");
    const ledger = new AgyAccountLedger(ledgerPath, cliDir);
    await expect(ledger.ownerOf(CONV_A)).rejects.toThrow("agy 会话账号记录损坏");
  });

  it("邮箱比较忽略大小写与首尾空白", () => {
    expect(sameAgyAccount(" A@Example.com", "a@example.com")).toBe(true);
    expect(sameAgyAccount("a@example.com", "b@example.com")).toBe(false);
  });
});
