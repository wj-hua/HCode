/**
 * agy 会话的账号归属：当前 agy CLI 登录的是哪个账号、每个 agy 会话属于哪个账号。
 *
 * 背景：多个 agy 账号共用 `~/.gemini/antigravity-cli/antigravity-oauth-token`，外部切号工具改写该文件即切换账号；
 * 同一会话在不同账号下续聊会串号，因此会话以「创建它的账号」为归属，发送前与当前登录账号比对。
 *
 * 数据来源（只读 agy 文件，不读取或保存任何 Token）：
 * - 当前账号：Token 文件里的 `id_token_email`；
 * - 会话归属：HCode 创建会话时记录到 `agy-accounts.json`；HCode 之前或之外创建的会话，
 *   从 agy 日志回填——每份日志先记录登录账号（`authenticated successfully as`），再记录新建的会话（`Created conversation`）。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgyAccountInfo } from "../../../shared/types.js";
import { AGY_DATA_DIR } from "./agyThinkingTranscript.js";

const TOKEN_FILE = "antigravity-oauth-token";
const TOKEN_EMAIL_KEY = "id_token_email";
const LOG_DIR = "log";
/** agy 日志文件名里的启动时刻（如 `acp-server-20261209_051910-4242.log`、`cli-20261209_181950.log`）。 */
const LOG_TIMESTAMP = /(\d{8}_\d{6})/;
const LOG_EVENTS = /authenticated successfully as (\S+)|Created conversation ([0-9a-f-]{36})/g;
/** 日志索引的复用时长；未命中时超过该时长才重新扫描，避免连续发送反复读日志。 */
const LOG_INDEX_TTL_MS = 60_000;

export type { AgyAccountInfo };

export function sameAgyAccount(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

/** 读取当前 agy CLI 登录账号。文件不存在返回 undefined；内容损坏时抛错，不当作「未登录」。 */
export async function readAgyLoginAccount(cliDir = AGY_DATA_DIR): Promise<string | undefined> {
  let raw: string;
  try {
    raw = await readFile(join(cliDir, TOKEN_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  const email = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>)[TOKEN_EMAIL_KEY] : undefined;
  return typeof email === "string" && email.trim() ? email.trim() : undefined;
}

/** 从一份 agy 日志文本里取出「会话 id → 创建时登录的账号」。 */
export function conversationOwnersInLog(text: string): Map<string, string> {
  const owners = new Map<string, string>();
  let account: string | undefined;
  for (const match of text.matchAll(LOG_EVENTS)) {
    if (match[1]) account = match[1];
    else if (match[2] && account && !owners.has(match[2])) owners.set(match[2], account);
  }
  return owners;
}

/** 会话归属账本：HCode 记录优先，缺失时从 agy 日志回填并落盘；归属一经确定不再改变。 */
export class AgyAccountLedger {
  /** 首次用到时才读取账本：文件损坏只影响 agy 发送与账号显示（明确报错），不阻断 HCode 启动。 */
  private loaded: Map<string, string> | null = null;
  private logIndex: { builtAt: number; owners: Map<string, string> } | null = null;

  constructor(
    private readonly path: string,
    private readonly cliDir = AGY_DATA_DIR,
    private readonly now: () => number = Date.now,
  ) {}

  private get owners(): Map<string, string> {
    this.loaded ??= readOwners(this.path);
    return this.loaded;
  }

  async ownerOf(conversationId: string): Promise<string | undefined> {
    const known = this.owners.get(conversationId);
    if (known) return known;
    const fromLogs = (await this.indexedOwners()).get(conversationId);
    if (fromLogs) this.record(conversationId, fromLogs);
    return fromLogs;
  }

  /** 记录会话归属；已有归属时保持不变（会话只属于创建它的账号）。 */
  record(conversationId: string, account: string) {
    if (this.owners.has(conversationId)) return;
    this.owners.set(conversationId, account);
    writeOwners(this.path, this.owners);
  }

  private async indexedOwners(): Promise<Map<string, string>> {
    if (this.logIndex && this.now() - this.logIndex.builtAt < LOG_INDEX_TTL_MS) return this.logIndex.owners;
    const owners = await scanLogOwners(join(this.cliDir, LOG_DIR));
    this.logIndex = { builtAt: this.now(), owners };
    return owners;
  }
}

/** 按日志启动时刻从旧到新扫描，同一会话以最早出现（即创建它）的账号为准。 */
async function scanLogOwners(logDir: string): Promise<Map<string, string>> {
  const names = await readdir(logDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [] as string[];
    throw error;
  });
  const logs = names
    .map((name) => ({ name, stamp: LOG_TIMESTAMP.exec(name)?.[1] }))
    .filter((log): log is { name: string; stamp: string } => log.name.endsWith(".log") && Boolean(log.stamp))
    .sort((a, b) => a.stamp.localeCompare(b.stamp) || a.name.localeCompare(b.name));
  const owners = new Map<string, string>();
  for (const log of logs) {
    const text = await readFile(join(logDir, log.name), "utf8");
    for (const [id, account] of conversationOwnersInLog(text)) {
      if (!owners.has(id)) owners.set(id, account);
    }
  }
  return owners;
}

function readOwners(path: string): Map<string, string> {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`agy 会话账号记录损坏（${path}）：${error instanceof Error ? error.message : String(error)}`);
  }
  const owners = new Map<string, string>();
  if (!parsed || typeof parsed !== "object") return owners;
  for (const [id, account] of Object.entries(parsed)) {
    if (typeof account === "string" && account.trim()) owners.set(id, account.trim());
  }
  return owners;
}

function writeOwners(path: string, owners: ReadonlyMap<string, string>) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(Object.fromEntries(owners), null, 2));
  renameSync(tmp, path);
}
