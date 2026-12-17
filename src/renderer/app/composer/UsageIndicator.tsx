// 主会话和协作子会话的上下文与吞吐统计，仅展示原生用量和已结算的计时样本。
import {
  Context,
  ContextContent,
  ContextContentBody,
  ContextTrigger,
} from "@/components/ai-elements/context.js";
import { cn } from "@/components/lib/utils.js";
import { Progress } from "@/components/ui/progress.js";
import { formatCompactTokenNumber } from "@/lib/tokenNumberFormat.js";
import type { ChatUsage } from "@hcode/shared/types";
import { Gauge } from "lucide-react";

const LOCALE = "zh-CN";
const percentFormat = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 1, style: "percent" });

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 items-center gap-2 text-ui-sm">
      <span className="min-w-0 truncate text-foreground-subtle">{label}</span>
      <span className="ml-auto shrink-0 text-right font-mono tabular-nums text-foreground">{value}</span>
    </div>
  );
}

function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${(ms / 1000).toFixed(1)}秒`;
  return `${Math.floor(seconds / 60)}分${seconds % 60}秒`;
}

/** 输入框与协作面板共用圆环。子会话首轮尚未结算时仍保留入口，缺失指标不显示为零。 */
export function UsageIndicator({ usage = {}, childStatus }: { usage?: ChatUsage; childStatus?: "running" | "finished" }) {
  const used = usage.contextUsedTokens;
  const window = usage.contextWindowTokens;
  const hasContext = used !== undefined && Number.isFinite(used) && used >= 0 && window !== undefined && Number.isFinite(window) && window > 0;
  const ratio = hasContext ? used / window : 0;
  const tone = ratio >= 0.9 ? "text-destructive" : ratio >= 0.75 ? "text-warning" : "text-foreground-subtle";
  const stats = usage.sessionStatistics;
  // 模型用时只算模型生成区间（两种口径相加），工具执行与审批等待不计入。
  const modelMs = stats ? stats.activeTurnMs + stats.responseSpeedMs : 0;
  if (!childStatus && !hasContext && !stats && !usage.statisticsSaveError) return null;
  const waiting = childStatus === "running";
  const speed = stats && modelMs > 0
    ? (stats.activeTurnTokens + stats.responseTokens) * 1000 / modelMs
    : usage.outputTokensPerSecond;
  const speedText = speed !== undefined && Number.isFinite(speed) && speed > 0 ? `${Math.round(speed)} tok/s` : undefined;
  const capacityLabel = hasContext ? `上下文容量 ${percentFormat.format(ratio)}` : "上下文容量";
  const speedLabel = speedText ? `输出速度 ${speedText}` : "输出速度";
  const label = childStatus ? `${capacityLabel}，${speedLabel}` : "上下文容量";

  return (
    <Context usedTokens={hasContext ? used : 0} maxTokens={hasContext ? window : 1}>
      <ContextTrigger aria-label={label} className={cn(tone, "focus-visible:ring-2 focus-visible:ring-ring")} />
      <ContextContent className="!w-80 !max-h-(--radix-hover-card-content-available-height) !overflow-y-auto !rounded-xl !shadow-md" side="top" sideOffset={2} collisionPadding={childStatus ? 8 : 0}>
        <ContextContentBody className="space-y-3">
          {hasContext ? (
            <div className="space-y-2">
              <div className="mb-3 flex min-w-0 items-center gap-3">
                <span className="shrink-0 text-ui-base font-medium text-foreground">上下文容量</span>
                <span className="ml-auto shrink-0 text-right font-mono text-ui-sm text-foreground-subtle">
                  {`${formatCompactTokenNumber(LOCALE, used)}/${formatCompactTokenNumber(LOCALE, window, { maximumFractionDigits: 0 })} (${percentFormat.format(ratio)})`}
                </span>
              </div>
              <Progress
                className="h-2 bg-surface"
                indicatorClassName={cn("min-w-2", ratio >= 0.9 ? "bg-destructive" : ratio >= 0.75 ? "bg-warning" : "bg-(--color-usage-chart-1)")}
                value={ratio * 100}
              />
            </div>
          ) : null}
          {childStatus && !hasContext ? <Row label="上下文容量" value={waiting ? "等待上报" : "暂无数据"} /> : null}
          {stats || childStatus ? (
            <div className={cn("grid gap-1.5", hasContext && "border-t border-border pt-3")}>
              {stats ? <>
                <div className="mb-1 flex min-w-0 items-center gap-2 text-ui-sm font-medium text-foreground">
                  <Gauge className="size-3.5 shrink-0" aria-hidden />
                  <span>会话统计</span>
                  <span className="ml-auto shrink-0 tabular-nums">{`${stats.turns} 轮 ${stats.toolCalls} 步`}</span>
                </div>
                {modelMs > 0 ? <Row label="模型用时" value={formatDuration(modelMs)} /> : null}
                <Row label="工具调用用时" value={formatDuration(stats.toolMs)} />
                {stats.ttftTurns > 0 ? <Row label="首 token 平均（TTFT）" value={formatDuration(stats.ttftMs / stats.ttftTurns)} /> : null}
              </> : null}
              {childStatus || modelMs > 0 ? (
                <Row label="输出速度（TPS）" value={speedText ?? (waiting ? "本轮结束后统计" : "暂无数据")} />
              ) : null}
            </div>
          ) : null}
          {usage.statisticsSaveError ? <p className="text-ui-xs text-warning">{usage.statisticsSaveError}</p> : null}
        </ContextContentBody>
      </ContextContent>
    </Context>
  );
}
