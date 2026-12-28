// 各 CLI 的订阅额度（5 小时 / 每周）统一换算成 AgentQuota：
// - Claude：Agent SDK 的 usage 控制请求（/usage 背后的数据，utilization 0–100，resets_at 为 ISO 时间）
// - Codex：app-server 的 account/rateLimits/read（usedPercent 0–100，resetsAt 为秒级时间戳，窗口时长看 windowDurationMins；含 rateLimitResetCredits 重置卡）
// - Antigravity：`agy -p /quota --output-format json` 的 command.data.groups（remaining_fraction 0–1，reset_time 为 ISO 时间）
import type {
  AgentQuota,
  QuotaGroup,
  QuotaResetCredit,
  QuotaResetCreditOutcome,
  QuotaResetCredits,
  QuotaResetCreditStatus,
  QuotaSource,
  QuotaWindow,
  QuotaWindowKind,
} from "../../shared/types.js";
import { isRecord, type JsonRecord } from "./rowProjectorBase.js";

const FIVE_HOURS_MIN = 5 * 60;
const WEEK_MIN = 7 * 24 * 60;

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function isoTime(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

/** 组内按 5 小时、每周、其他排列（同类保持原顺序）。 */
function sortWindows(windows: QuotaWindow[]): QuotaWindow[] {
  const order: Record<QuotaWindowKind, number> = { "5h": 0, weekly: 1, other: 2 };
  return windows.sort((a, b) => order[a.kind] - order[b.kind]);
}

function makeWindow(kind: QuotaWindowKind, label: string, usedPercent: number, resetsAt?: number): QuotaWindow {
  return { kind, label, usedPercent: clampPercent(usedPercent), ...(resetsAt !== undefined ? { resetsAt } : {}) };
}

export function quotaError(agent: QuotaSource, error: unknown): AgentQuota {
  const message = error instanceof Error ? error.message : String(error);
  return { agent, status: "error", message, groups: [], updatedAt: Date.now() };
}

export function quotaUnavailable(agent: QuotaSource, message: string): AgentQuota {
  return { agent, status: "unavailable", message, groups: [], updatedAt: Date.now() };
}

// ───────────────────────── Claude ─────────────────────────

const CLAUDE_WINDOWS: [key: string, kind: QuotaWindowKind, label: string][] = [
  ["five_hour", "5h", "5 小时"],
  ["seven_day", "weekly", "每周"],
  ["seven_day_opus", "weekly", "每周 · Opus"],
  ["seven_day_sonnet", "weekly", "每周 · Sonnet"],
];

/** 参数是 SDK usage 请求的返回值（SDKControlGetUsageResponse）。 */
export function claudeQuota(usage: unknown, now = Date.now()): AgentQuota {
  if (!isRecord(usage) || !usage.rate_limits_available || !isRecord(usage.rate_limits)) {
    return { ...quotaUnavailable("claude", "当前登录方式没有订阅额度（API key、Bedrock、Vertex 等）"), updatedAt: now };
  }
  const limits = usage.rate_limits;
  const windows: QuotaWindow[] = [];
  const add = (label: string, kind: QuotaWindowKind, entry: unknown) => {
    if (!isRecord(entry) || typeof entry.utilization !== "number") return;
    windows.push(makeWindow(kind, label, entry.utilization, isoTime(entry.resets_at)));
  };
  for (const [key, kind, label] of CLAUDE_WINDOWS) add(label, kind, limits[key]);
  for (const entry of Array.isArray(limits.model_scoped) ? limits.model_scoped : []) {
    if (!isRecord(entry) || typeof entry.display_name !== "string") continue;
    const label = `每周 · ${entry.display_name}`;
    if (!windows.some((item) => item.label === label)) add(label, "weekly", entry);
  }
  const plan = typeof usage.subscription_type === "string" ? usage.subscription_type : undefined;
  return {
    agent: "claude",
    status: "ok",
    ...(plan ? { plan } : {}),
    groups: windows.length ? [{ windows }] : [],
    updatedAt: now,
  };
}

// ───────────────────────── Codex ─────────────────────────

function codexWindowLabel(minutes: number | null): [QuotaWindowKind, string] {
  if (minutes === FIVE_HOURS_MIN) return ["5h", "5 小时"];
  if (minutes === WEEK_MIN) return ["weekly", "每周"];
  if (minutes === null) return ["other", "额度"];
  if (minutes % (24 * 60) === 0) return ["other", `${minutes / (24 * 60)} 天`];
  if (minutes % 60 === 0) return ["other", `${minutes / 60} 小时`];
  return ["other", `${minutes} 分钟`];
}

function codexWindows(snapshot: JsonRecord): QuotaWindow[] {
  const windows: QuotaWindow[] = [];
  for (const entry of [snapshot.primary, snapshot.secondary]) {
    if (!isRecord(entry) || typeof entry.usedPercent !== "number") continue;
    const minutes = typeof entry.windowDurationMins === "number" ? entry.windowDurationMins : null;
    const [kind, label] = codexWindowLabel(minutes);
    const resetsAt = typeof entry.resetsAt === "number" ? entry.resetsAt * 1000 : undefined;
    windows.push(makeWindow(kind, label, entry.usedPercent, resetsAt));
  }
  return sortWindows(windows);
}

const VALID_RESET_CREDIT_STATUSES = new Set<QuotaResetCreditStatus>([
  "available",
  "redeeming",
  "redeemed",
  "unknown",
]);

const VALID_RESET_CREDIT_OUTCOMES = new Set<QuotaResetCreditOutcome>([
  "reset",
  "nothingToReset",
  "noCredit",
  "alreadyRedeemed",
]);

function unixSecondsToMs(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value * 1000 : undefined;
}

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function parseCodexResetCredit(entry: unknown): QuotaResetCredit | null {
  if (!isRecord(entry)) return null;
  const id = nonEmptyText(entry.id);
  if (!id) return null;
  const rawStatus = entry.status;
  const status: QuotaResetCreditStatus =
    typeof rawStatus === "string" && VALID_RESET_CREDIT_STATUSES.has(rawStatus as QuotaResetCreditStatus)
      ? (rawStatus as QuotaResetCreditStatus)
      : "unknown";
  const grantedAt = unixSecondsToMs(entry.grantedAt);
  const expiresAt = unixSecondsToMs(entry.expiresAt);
  const title = nonEmptyText(entry.title);
  const description = nonEmptyText(entry.description);
  return {
    id,
    status,
    ...(grantedAt !== undefined ? { grantedAt } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
  };
}

/** 解析 Codex account/rateLimits/read 返回的 rateLimitResetCredits；缺少有效数据时返回 undefined。 */
function parseCodexResetCredits(raw: unknown): QuotaResetCredits | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.availableCount !== "number" || !Number.isFinite(raw.availableCount)) return undefined;
  const availableCount = Math.max(0, Math.floor(raw.availableCount));
  const credits = (Array.isArray(raw.credits) ? raw.credits : [])
    .map(parseCodexResetCredit)
    .filter((item): item is QuotaResetCredit => item !== null)
    .sort((a, b) => {
      // 可用卡排前，同状态按最早过期优先（无过期时间排后）
      const availableDiff = Number(b.status === "available") - Number(a.status === "available");
      if (availableDiff !== 0) return availableDiff;
      if (a.expiresAt === undefined && b.expiresAt === undefined) return 0;
      if (a.expiresAt === undefined) return 1;
      if (b.expiresAt === undefined) return -1;
      return a.expiresAt - b.expiresAt;
    });
  return { availableCount, credits, canRedeem: true };
}

/** 校验 Codex account/rateLimitResetCredit/consume 返回的 outcome；格式异常时抛错避免假成功。 */
export function codexResetOutcome(response: unknown): QuotaResetCreditOutcome {
  if (
    isRecord(response) &&
    typeof response.outcome === "string" &&
    VALID_RESET_CREDIT_OUTCOMES.has(response.outcome as QuotaResetCreditOutcome)
  ) {
    return response.outcome as QuotaResetCreditOutcome;
  }
  throw new Error("account/rateLimitResetCredit/consume 返回格式无法识别");
}

/** 将重置卡兑换结果映射为用户可见的中文提示。 */
export function resetCreditOutcomeMessage(outcome: QuotaResetCreditOutcome): string {
  switch (outcome) {
    case "reset":
      return "已使用重置卡，Codex 额度已重置";
    case "nothingToReset":
      return "当前额度无需重置，未消耗重置卡";
    case "noCredit":
      return "当前没有可用的重置卡";
    case "alreadyRedeemed":
      return "该重置卡已被使用";
  }
}

/** 参数是 account/rateLimits/read 的返回值（GetAccountRateLimitsResponse）。 */
export function codexQuota(response: unknown, now = Date.now()): AgentQuota {
  if (!isRecord(response)) return { ...quotaError("codex", "account/rateLimits/read 返回格式无法识别"), updatedAt: now };
  // 多个计量桶时（rateLimitsByLimitId）逐个列出；默认的 codex 桶排第一且不单独命名
  const byId = isRecord(response.rateLimitsByLimitId) ? response.rateLimitsByLimitId : null;
  const snapshots = (byId ? Object.values(byId) : [response.rateLimits]).filter(isRecord);
  if (snapshots.length === 0 && isRecord(response.rateLimits)) snapshots.push(response.rateLimits);
  snapshots.sort((a, b) => Number(b.limitId === "codex") - Number(a.limitId === "codex"));
  const groups: QuotaGroup[] = [];
  let plan: string | undefined;
  for (const snapshot of snapshots) {
    const windows = codexWindows(snapshot);
    if (typeof snapshot.planType === "string" && snapshot.planType !== "unknown") plan ??= snapshot.planType;
    if (windows.length === 0) continue;
    const name =
      snapshot.limitId === "codex" || snapshot.limitId == null
        ? undefined
        : typeof snapshot.limitName === "string" && snapshot.limitName
          ? snapshot.limitName
          : String(snapshot.limitId);
    groups.push({ ...(name ? { name } : {}), windows });
  }
  if (groups.length > 1 && !groups[0]!.name) groups[0] = { name: "Codex", windows: groups[0]!.windows };
  const resetCredits = parseCodexResetCredits(response.rateLimitResetCredits);
  return {
    agent: "codex",
    status: "ok",
    ...(plan ? { plan } : {}),
    groups,
    ...(resetCredits ? { resetCredits } : {}),
    updatedAt: now,
  };
}

// ───────────────────────── Antigravity ─────────────────────────

/** stdout 可能夹带日志行，取最后一个能解析的 JSON 对象行。 */
function lastJsonLine(stdout: string): JsonRecord | null {
  const lines = stdout.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("{"));
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const value: unknown = JSON.parse(lines[i]!);
      if (isRecord(value)) return value;
    } catch {
      // 继续找上一行
    }
  }
  return null;
}

/** 参数是 `agy -p /quota --output-format json` 的 stdout。 */
export function agyQuota(stdout: string, now = Date.now()): AgentQuota {
  const result = lastJsonLine(stdout);
  const data = isRecord(result?.command) && isRecord(result.command.data) ? result.command.data : null;
  if (!result || !data || !Array.isArray(data.groups)) {
    const detail = typeof result?.response === "string" && result.response.trim() ? result.response.trim() : stdout.trim();
    return { ...quotaError("agy", detail || "agy /quota 没有返回额度数据"), updatedAt: now };
  }
  const groups: QuotaGroup[] = [];
  for (const group of data.groups.filter(isRecord)) {
    const windows: QuotaWindow[] = [];
    for (const bucket of Array.isArray(group.buckets) ? group.buckets.filter(isRecord) : []) {
      if (bucket.disabled === true || typeof bucket.remaining_fraction !== "number") continue;
      const kind: QuotaWindowKind = bucket.window === "5h" ? "5h" : bucket.window === "weekly" ? "weekly" : "other";
      const label =
        kind === "5h" ? "5 小时" : kind === "weekly" ? "每周" : typeof bucket.name === "string" ? bucket.name : "额度";
      windows.push(makeWindow(kind, label, (1 - bucket.remaining_fraction) * 100, isoTime(bucket.reset_time)));
    }
    if (windows.length === 0) continue;
    groups.push({ ...(typeof group.name === "string" && group.name ? { name: group.name } : {}), windows: sortWindows(windows) });
  }
  return { agent: "agy", status: "ok", groups, updatedAt: now };
}
