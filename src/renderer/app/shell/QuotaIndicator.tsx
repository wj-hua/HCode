// 侧边栏底部的订阅额度：每个来源一个徽标 + 5 小时 / 每周两条迷你进度条，点开是详细面板。
// 来源多、放不下时进度条一起缩短（最短 12px），保证每个来源都露出来。
import type {
  AgentQuota,
  QuotaGroup,
  QuotaResetCredit,
  QuotaResetCredits,
  QuotaWindow,
} from "@hcode/shared/types";
import { quotaSourceName } from "@hcode/shared/agents";
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  InfoIcon,
  RefreshCwIcon,
  RotateCcwIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { cn } from "@/components/lib/utils.js";
import { isRemote } from "../bridge";
import { AgentBadge } from "../AgentBadge";
import { formatExpiry, formatRelativeTime, formatResetIn } from "../format";
import { useAppStore } from "../store/appStore";
import { orderedQuotas, useQuotaStore } from "../store/quotaStore";

/** 定时刷新间隔；主进程缓存 3 分钟，未过期时这次请求直接返回缓存。 */
const POLL_MS = 5 * 60 * 1000;

interface RedeemFeedback {
  tone: "success" | "info" | "error";
  text: string;
}

function remainingPercent(limit: QuotaWindow): number {
  return Math.max(0, Math.floor(100 - limit.usedPercent));
}

function barColor(remaining: number): string {
  if (remaining <= 10) return "bg-rose-500 dark:bg-rose-400";
  if (remaining <= 30) return "bg-amber-500 dark:bg-amber-400";
  return "bg-emerald-500 dark:bg-emerald-400";
}

function statusTextColor(remaining: number): string {
  if (remaining <= 10) return "text-rose-500 dark:text-rose-400 font-bold";
  if (remaining <= 30) return "text-amber-500 dark:text-amber-400 font-semibold";
  return "text-foreground font-semibold";
}

/** 迷你条只看第一组（主额度）的 5 小时和每周窗口。 */
function headlineWindows(quota: AgentQuota): QuotaWindow[] {
  const windows = quota.groups[0]?.windows ?? [];
  const picked = [windows.find((item) => item.kind === "5h"), windows.find((item) => item.kind === "weekly")];
  const result = picked.filter((item): item is QuotaWindow => item !== undefined);
  return result.length ? result : windows.slice(0, 2);
}

/** 优先挑选最早过期的可用重置卡；后端未给明细时返回 undefined（交由后端自动选卡）。 */
function nextAvailableCredit(resetCredits: QuotaResetCredits): QuotaResetCredit | undefined {
  return resetCredits.credits.find((item) => item.status === "available");
}

function MiniBar({ limit }: { limit: QuotaWindow }) {
  const remaining = remainingPercent(limit);
  return (
    <span className="block h-[3px] w-full overflow-hidden rounded-full bg-foreground/15 dark:bg-white/15">
      <span
        className={cn("block h-full rounded-full transition-all duration-300", barColor(remaining))}
        style={{ width: `${remaining}%` }}
      />
    </span>
  );
}

function QuotaChip({ quota }: { quota: AgentQuota }) {
  const windows = quota.status === "ok" ? headlineWindows(quota) : [];
  const resetCount = quota.status === "ok" ? (quota.resetCredits?.availableCount ?? 0) : 0;
  const parts = windows.map((item) => `${item.label}剩余 ${remainingPercent(item)}%`);
  if (resetCount > 0) parts.push(`重置卡 ${resetCount} 张`);
  const title = parts.join("，") || quota.message || "";
  return (
    <span
      className={cn(
        "flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 transition-colors",
        windows.length === 0 && "opacity-40",
      )}
      title={quota.autoRefreshPaused ?? `${quotaSourceName(quota.agent)}${title ? `：${title}` : ""}`}
    >
      <AgentBadge agent={quota.agent} />
      {windows.length ? (
        <span className="flex w-7 min-w-3 flex-col gap-[2px]">
          {windows.map((item) => (
            <MiniBar key={item.label} limit={item} />
          ))}
        </span>
      ) : null}
    </span>
  );
}

function WindowRow({ limit, now }: { limit: QuotaWindow; now: number }) {
  const remaining = remainingPercent(limit);
  return (
    <div className="flex items-center gap-2 py-0.5 text-ui-xs">
      <span
        className="min-w-10 max-w-16 shrink-0 truncate text-[11px] font-medium text-foreground-subtle"
        title={limit.label}
      >
        {limit.label}
      </span>
      <div className="relative h-1.5 min-w-12 flex-1 overflow-hidden rounded-full bg-foreground/10 dark:bg-white/10">
        <div
          className={cn("h-full rounded-full transition-all duration-300", barColor(remaining))}
          style={{ width: `${remaining}%` }}
        />
      </div>
      <div className="flex shrink-0 items-center justify-end gap-1.5 tabular-nums text-right">
        <span className={cn("w-9 text-right font-semibold text-ui-xs", statusTextColor(remaining))}>
          {remaining}%
        </span>
        {limit.resetsAt ? (
          <span
            className="w-[6.5rem] truncate text-right text-[11px] text-foreground-subtle/70"
            title={new Date(limit.resetsAt).toLocaleString()}
          >
            {formatResetIn(limit.resetsAt, now)}
          </span>
        ) : (
          <span className="w-[6.5rem]" />
        )}
      </div>
    </div>
  );
}

function GroupBlock({ group, now }: { group: QuotaGroup; now: number }) {
  return (
    <div className="space-y-0.5">
      {group.name ? (
        <div className="flex items-center gap-1.5 pt-0.5 pb-0 text-[10px] font-medium uppercase tracking-wider text-foreground-subtle/80">
          <span>{group.name}</span>
          <div className="h-px flex-1 bg-border/40" />
        </div>
      ) : null}
      <div className="space-y-0.5">
        {group.windows.map((item) => (
          <WindowRow key={item.label} limit={item} now={now} />
        ))}
      </div>
    </div>
  );
}

/** 展示可用重置卡并提供内联二次确认后兑换，避免 Popover 内嵌套模态框引发焦点冲突。 */
function ResetCreditsBlock({
  quota,
  resetCredits,
  now,
  confirming,
  redeeming,
  onRequestConfirm,
  onCancelConfirm,
  onConfirmRedeem,
}: {
  quota: AgentQuota;
  resetCredits: QuotaResetCredits;
  now: number;
  confirming: boolean;
  redeeming: boolean;
  onRequestConfirm: () => void;
  onCancelConfirm: () => void;
  onConfirmRedeem: (creditId?: string) => void;
}) {
  const nextCredit = nextAvailableCredit(resetCredits);
  const title = nextCredit?.title || "额度重置卡";
  const expiryText = nextCredit?.expiresAt ? formatExpiry(nextCredit.expiresAt, now) : undefined;
  const expiryTitle = nextCredit?.expiresAt ? new Date(nextCredit.expiresAt).toLocaleString() : undefined;
  const subline = expiryText
    ? resetCredits.availableCount > 1
      ? `最早 ${expiryText}`
      : expiryText
    : nextCredit?.description || "可立即重置当前订阅限额";

  return (
    <div className="rounded-lg border border-amber-500/25 bg-amber-500/8 px-2.5 py-1.5">
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-foreground">
            <RotateCcwIcon className="size-3 shrink-0 text-amber-600 dark:text-amber-400" />
            <span className="truncate" title={title}>
              {title}
            </span>
          </div>
          <p className="mt-0.5 truncate text-[10px] text-foreground-subtle" title={expiryTitle ?? subline}>
            {subline}
          </p>
        </div>
        {!isRemote && resetCredits.canRedeem && !confirming ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={redeeming}
            className="h-6 shrink-0 rounded-md border-amber-500/40 bg-background/80 px-2 text-[11px] font-medium text-foreground hover:bg-amber-500/15"
            onClick={onRequestConfirm}
          >
            使用
          </Button>
        ) : null}
      </div>

      {confirming ? (
        <div className="mt-2 space-y-1.5 border-t border-amber-500/20 pt-1.5">
          <p className="text-[11px] leading-relaxed text-foreground-subtle">
            将消耗 1 张{quotaSourceName(quota.agent)}重置卡（{title}
            {expiryText ? `，${expiryText}` : ""}），立即重置当前限额，操作不可撤销。
          </p>
          <div className="flex items-center justify-end gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={redeeming}
              className="h-6 rounded-md px-2 text-[11px]"
              onClick={onCancelConfirm}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={redeeming}
              className="h-6 rounded-md bg-amber-600 px-2 text-[11px] font-medium text-white hover:bg-amber-600/90 dark:bg-amber-500 dark:text-zinc-950 dark:hover:bg-amber-400"
              onClick={() => onConfirmRedeem(nextCredit?.id)}
            >
              {redeeming ? "使用中..." : "确认使用"}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function AgentSection({
  quota,
  now,
  panelOpen,
}: {
  quota: AgentQuota;
  now: number;
  panelOpen: boolean;
}) {
  const redeeming = useQuotaStore((state) => Boolean(state.redeeming[quota.agent]));
  const redeemResetCredit = useQuotaStore((state) => state.redeemResetCredit);
  const [confirming, setConfirming] = useState(false);
  const [feedback, setFeedback] = useState<RedeemFeedback | null>(null);
  const effectiveNow = Math.max(now, quota.updatedAt);
  const resetCredits = quota.status === "ok" ? quota.resetCredits : undefined;
  const availableCount = resetCredits?.availableCount ?? 0;

  useEffect(() => {
    if (!panelOpen) {
      setConfirming(false);
      setFeedback(null);
    }
  }, [panelOpen]);

  useEffect(() => {
    if (availableCount === 0) setConfirming(false);
  }, [availableCount]);

  async function handleConfirmRedeem(creditId?: string) {
    setFeedback(null);
    try {
      const result = await redeemResetCredit(quota.agent, creditId);
      setConfirming(false);
      setFeedback({
        tone: result.outcome === "reset" ? "success" : "info",
        text: result.quota ? result.message : result.message + "。额度刷新失败，稍后将自动重查。",
      });
    } catch (error) {
      setConfirming(false);
      const message = error instanceof Error ? error.message : String(error);
      setFeedback({ tone: "error", text: message || "使用重置卡失败" });
    }
  }

  return (
    <div className="space-y-1.5 rounded-xl border border-border/60 bg-surface/35 px-2.5 py-2 transition-colors hover:bg-surface/50">
      <div className="flex items-center justify-between gap-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <AgentBadge agent={quota.agent} className="size-3.5 rounded text-[9px]" />
          <span className="truncate text-ui-xs font-semibold text-foreground">
            {quotaSourceName(quota.agent)}
          </span>
          {quota.plan ? (
            <span className="shrink-0 rounded border border-border/50 bg-foreground/6 px-1 py-0.5 text-[9px] font-medium leading-none uppercase tracking-wider text-foreground-subtle">
              {quota.plan}
            </span>
          ) : null}
        </div>
        {quota.autoRefreshPaused ? (
          <span className="shrink-0 text-ui-xs text-foreground-subtle">自动刷新已暂停</span>
        ) : quota.status === "error" ? (
          <span className="shrink-0 text-[10px] font-medium text-destructive">异常</span>
        ) : quota.status === "unavailable" ? (
          <span className="shrink-0 text-[10px] font-medium text-foreground-subtlest">未配置</span>
        ) : resetCredits ? (
          <span
            className={cn(
              "shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none tabular-nums",
              availableCount > 0
                ? "border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-300"
                : "border-border/50 bg-foreground/5 text-foreground-subtlest",
            )}
          >
            重置卡 {availableCount} 张
          </span>
        ) : null}
      </div>

      {quota.autoRefreshPaused && (
        <p className="text-ui-xs leading-relaxed text-foreground-subtle" role="status">
          {quota.autoRefreshPaused}。{quota.updatedAt > 0 && "下方为上次查询结果。"}手动刷新不检查 IP。
        </p>
      )}
      {quota.autoRefreshPaused && !quota.updatedAt ? null : quota.status === "error" ? (
        <div className="flex items-start gap-1.5 rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-ui-xs text-destructive">
          <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" />
          <span className="leading-relaxed break-words">{quota.message || "读取额度失败"}</span>
        </div>
      ) : quota.status === "unavailable" || quota.groups.length === 0 ? (
        <div className="flex items-center gap-1.5 rounded-lg border border-border/40 bg-surface/60 px-2.5 py-1.5 text-ui-xs text-foreground-subtle">
          <InfoIcon className="size-3.5 shrink-0 text-foreground-subtlest" />
          <span>{quota.message || "当前登录方式无订阅额度"}</span>
        </div>
      ) : (
        <div className="space-y-1.5">
          <div className="space-y-1">
            {quota.groups.map((group, index) => (
              <GroupBlock key={group.name ?? index} group={group} now={effectiveNow} />
            ))}
          </div>

          {resetCredits && availableCount > 0 ? (
            <ResetCreditsBlock
              quota={quota}
              resetCredits={resetCredits}
              now={effectiveNow}
              confirming={confirming}
              redeeming={redeeming}
              onRequestConfirm={() => {
                setFeedback(null);
                setConfirming(true);
              }}
              onCancelConfirm={() => setConfirming(false)}
              onConfirmRedeem={(creditId) => void handleConfirmRedeem(creditId)}
            />
          ) : null}

          {feedback ? (
            <div
              role="status"
              className={cn(
                "flex items-start gap-1.5 rounded-lg border px-2 py-1.5 text-[11px] leading-relaxed",
                feedback.tone === "success" &&
                  "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
                feedback.tone === "info" && "border-border/50 bg-surface/70 text-foreground-subtle",
                feedback.tone === "error" && "border-destructive/30 bg-destructive/10 text-destructive",
              )}
            >
              {feedback.tone === "success" ? (
                <CheckCircle2Icon className="mt-0.5 size-3.5 shrink-0" />
              ) : feedback.tone === "error" ? (
                <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" />
              ) : (
                <InfoIcon className="mt-0.5 size-3.5 shrink-0" />
              )}
              <span className="break-words">{feedback.text}</span>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

export function QuotaIndicator() {
  const agentStatuses = useAppStore((state) => state.agentStatuses);
  const quotas = useQuotaStore((state) => state.quotas);
  const loading = useQuotaStore((state) => state.loading);
  const load = useQuotaStore((state) => state.load);
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [load]);

  useEffect(() => {
    if (agentStatuses) void load();
  }, [agentStatuses, load]);

  // 面板打开时每分钟刷新一次倒计时
  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [open]);

  const list = orderedQuotas(quotas).filter((quota) =>
    agentStatuses?.some((status) => status.kind === quota.agent && status.found),
  );
  if (list.length === 0) return null;
  const validTimestamps = list.map((q) => q.updatedAt).filter((t) => t > 0);
  const updatedAt = validTimestamps.length > 0 ? Math.min(...validTimestamps) : 0;

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) void load();
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          className="group flex h-7 min-w-0 items-center gap-1 overflow-hidden rounded-lg border border-transparent px-1.5 transition-all hover:border-border/60 hover:bg-surface/80 active:bg-surface"
          aria-label="订阅额度"
        >
          {list.map((quota) => (
            <QuotaChip key={quota.agent} quota={quota} />
          ))}
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={8}
        className="w-[360px] gap-0 overflow-hidden rounded-2xl border-border/80 bg-popover/95 p-0 shadow-2xl backdrop-blur-md"
      >
        <div className="flex items-center justify-between border-b border-border/60 bg-surface/40 px-3 py-2">
          <div className="flex items-center gap-2">
            <span className="text-ui-xs font-semibold tracking-tight text-foreground">订阅额度</span>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-border/50 bg-surface px-2 py-0.5 text-[10px] font-medium text-foreground-subtle">
              <span className={cn("size-1.5 rounded-full", loading ? "animate-pulse bg-amber-400" : "bg-emerald-500")} />
              {loading ? "更新中..." : updatedAt > 0 ? `更新于 ${formatRelativeTime(updatedAt, Math.max(now, updatedAt))}` : "暂无数据"}
            </span>
          </div>
          <Button
            variant="ghost"
            size="icon-xs"
            className="size-5 rounded text-foreground-subtle transition-all hover:bg-surface hover:text-foreground active:scale-95"
            disabled={loading}
            aria-label="刷新"
            title="刷新额度"
            onClick={() => void load(true)}
          >
            <RefreshCwIcon className={cn("size-3 transition-transform", loading && "animate-spin")} />
          </Button>
        </div>
        <div className="max-h-[75vh] space-y-1.5 overflow-y-auto p-2">
          {list.map((quota) => (
            <AgentSection key={quota.agent} quota={quota} now={now} panelOpen={open} />
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
