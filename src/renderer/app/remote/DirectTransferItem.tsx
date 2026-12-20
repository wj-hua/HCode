// 上传和下载共用的单文件进度与操作。中继确认必须由用户触发，切换通道由队列负责。
import { CloudIcon, HardDriveDownloadIcon, PauseIcon, PlayIcon, RotateCcwIcon, XIcon, ZapIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import type { DirectItem } from "./useDirectFiles";
import { calcDirectProgress, formatByteSize, formatTransferRate, getPhasePresentation, PhaseIcon, RouteBadge,
  type DirectTransferDirection } from "./DirectTransferStatus";

export interface DirectTransferCardProps {
  item: DirectItem;
  direction: DirectTransferDirection;
  /** 目标执行节点名（上传时展示目的地，如 “Mac mini”）。 */
  targetLabel?: string;
  onPause?: () => void;
  onResume?: () => void;
  onCancel?: () => void;
  /** 仅 >20 MiB 直连失败进入 confirmRelay 时展示：明确确认当前任务改走云中继。 */
  onConfirmRelay?: () => void;
  /** 仅下载就绪态展示：触发保存到本机。 */
  onSave?: () => void;
  className?: string;
}

/** 操作按钮与进度分离，确认回退时只展示一组明确的选择。 */
function TransferActions({ item, direction, onPause, onResume, onCancel, onSave }: DirectTransferCardProps) {
  const actionVerb = direction === "upload" ? "上传" : "下载";
  const isConfirmRelay = item.phase === "confirmRelay";
  const showPause = item.phase === "transferring" && Boolean(onPause);
  const showResume = (item.phase === "paused" || item.phase === "failed") && Boolean(onResume);
  const showSave = direction === "download" && item.phase === "ready" && Boolean(onSave);
  // confirmRelay 态在下方确认区集中呈现「使用中继 / 重试直连 / 取消」，避免右上角重复出现取消图标。
  const showTopCancel = !isConfirmRelay && Boolean(onCancel);
  const cancelLabel = item.phase === "failed" || item.phase === "ready" ? "移除" : `取消${actionVerb}`;
  return (
    <div className="flex shrink-0 items-center gap-1">
      {showSave ? (
        <Button
          type="button"
          size="sm"
          onClick={onSave}
          aria-label={`保存 ${item.name} 到本机`}
          className="h-7 gap-1 rounded-lg px-2.5 text-xs max-sm:h-11"
        >
          <HardDriveDownloadIcon className="size-3.5" />
          <span>保存到本机</span>
        </Button>
      ) : null}
      {showPause ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-md"
          onClick={onPause}
          title={`暂停${actionVerb}`}
          aria-label={`暂停${actionVerb} ${item.name}`}
          className="max-sm:size-11 text-foreground-subtle hover:text-foreground"
        >
          <PauseIcon className="size-3.5" />
        </Button>
      ) : null}
      {showResume ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-md"
          onClick={onResume}
          title={item.phase === "failed" ? `重试${actionVerb}` : `恢复${actionVerb}`}
          aria-label={`${item.phase === "failed" ? "重试" : "恢复"}${actionVerb} ${item.name}`}
          className={cn(
            "max-sm:size-11",
            item.phase === "failed"
              ? "text-destructive hover:text-destructive"
              : "text-brand hover:text-brand",
          )}
        >
          {item.phase === "failed" ? <RotateCcwIcon className="size-3.5" /> : <PlayIcon className="size-3.5" />}
        </Button>
      ) : null}
      {showTopCancel ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-md"
          onClick={onCancel}
          title={cancelLabel}
          aria-label={`${cancelLabel} ${item.name}`}
          className="max-sm:size-11 text-foreground-subtle hover:text-foreground"
        >
          <XIcon className="size-3.5" />
        </Button>
      ) : null}
    </div>
  );
}

function RelayConfirmation({ item, direction, onResume, onCancel, onConfirmRelay }: DirectTransferCardProps) {
  const actionVerb = direction === "upload" ? "上传" : "下载";
  const remainingBytes = Math.max(0, item.size - item.transferred);
  return (
    <div className="rounded-lg border border-warning/30 bg-warning/8 px-2.5 py-2 text-xs leading-relaxed text-foreground">
      <p className="break-words">
        剩余 {formatByteSize(remainingBytes)} 将占用 GTools 云中继带宽。仅限本次，直连恢复后自动切回。
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {onConfirmRelay ? (
          <Button
            type="button"
            size="sm"
            onClick={onConfirmRelay}
            aria-label={`使用云中继继续${actionVerb} ${item.name}`}
            className="h-7 gap-1 rounded-lg px-2.5 text-xs focus-visible:ring-2 focus-visible:ring-brand/50 max-sm:h-11 max-sm:px-3 max-[360px]:px-2 max-[360px]:[&_svg]:hidden"
          >
            <CloudIcon className="size-3.5" />
            <span>使用中继</span>
          </Button>
        ) : null}
        {onResume ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onResume}
            aria-label={`重试直连 ${item.name}`}
            className="h-7 gap-1 rounded-lg px-2.5 text-xs focus-visible:ring-2 focus-visible:ring-brand/50 max-sm:h-11 max-sm:px-3 max-[360px]:px-2 max-[360px]:[&_svg]:hidden"
          >
            <RotateCcwIcon className="size-3.5" />
            <span>重试直连</span>
          </Button>
        ) : null}
        {onCancel ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onCancel}
            aria-label={`取消${actionVerb} ${item.name}`}
            className="h-7 gap-1 rounded-lg px-2.5 text-xs text-foreground-subtle hover:text-foreground focus-visible:ring-2 focus-visible:ring-brand/50 max-sm:h-11 max-sm:px-3 max-[360px]:px-2 max-[360px]:[&_svg]:hidden"
          >
            <XIcon className="size-3.5" />
            <span>取消</span>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** 进度条显示已校验的位置，文件真正就绪后才提供保存操作。 */
export function DirectTransferItem(props: DirectTransferCardProps) {
  const { item, direction, targetLabel, onSave, className } = props;
  const percent = calcDirectProgress(item);
  const view = getPhasePresentation(item.phase, direction, percent, item.route);
  const actionVerb = direction === "upload" ? "上传" : "下载";
  const sizeDetail = item.size > 0 ? `${formatByteSize(item.transferred)} / ${formatByteSize(item.size)}` : null;
  const rateText = item.phase === "transferring" ? formatTransferRate(item.bytesPerSecond) : null;
  const isConfirmRelay = item.phase === "confirmRelay";
  const showRouteBadge = item.phase === "transferring" || item.phase === "paused" || item.phase === "verifying";
  const showSave = direction === "download" && item.phase === "ready" && Boolean(onSave);

  return (
    <div
      role={view.statusRole}
      aria-live={item.phase === "failed" || isConfirmRelay ? "assertive" : "polite"}
      className={cn(
        "relative flex min-w-0 flex-col gap-2 overflow-hidden rounded-xl border bg-background px-3 py-2 text-ui-sm transition-colors",
        view.borderClass,
        className,
      )}
    >
      <div className="flex min-w-0 items-start gap-2">
        <PhaseIcon phase={item.phase} name={item.name} route={item.route} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 truncate font-medium text-foreground" title={item.name}>
              {item.name}
            </span>
            {targetLabel ? (
              <span className="hidden shrink-0 items-center gap-0.5 rounded bg-surface px-1.5 py-0.5 text-[11px] text-foreground-subtle sm:inline-flex">
                <ZapIcon aria-hidden className="size-3 text-brand" />
                <span className="max-w-28 truncate">{targetLabel}</span>
              </span>
            ) : null}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span className={cn("font-medium tabular-nums", view.badgeClass)}>{view.label}</span>
            {showRouteBadge ? <RouteBadge route={item.route} /> : null}
            {rateText ? (
              <span className="whitespace-nowrap font-medium tabular-nums text-foreground-subtle">{rateText}</span>
            ) : null}
            {sizeDetail ? (
              <span className="break-words tabular-nums text-foreground-subtle">
                {showSave ? formatByteSize(item.size) : sizeDetail}
              </span>
            ) : null}
          </div>
        </div>

        <TransferActions {...props} />
      </div>
      {isConfirmRelay ? <RelayConfirmation {...props} /> : null}
      {item.phase === "failed" && item.error ? (
        <p className="break-words text-xs leading-relaxed text-destructive">
          {item.error}
        </p>
      ) : null}

      <div
        role="progressbar"
        aria-label={`${item.name} ${actionVerb}进度`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="h-1 w-full overflow-hidden rounded-full bg-surface"
      >
        <div
          className={cn(
            "h-full rounded-full transition-[width] duration-200 motion-reduce:transition-none",
            view.barClass,
            item.phase === "connecting" && "w-1/3 animate-pulse motion-reduce:animate-none",
          )}
          style={item.phase === "connecting" ? undefined : { width: `${percent}%` }}
        />
      </div>
    </div>
  );
}
