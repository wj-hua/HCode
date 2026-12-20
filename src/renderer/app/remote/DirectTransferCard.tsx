// 会话上传队列与文件预览下载条，复用同一套单文件操作与回退确认。
import { ArrowDownToLineIcon, CloudIcon, ZapIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import type { DirectItem } from "./useDirectFiles";
import { DirectTransferItem } from "./DirectTransferItem";

function queueHint(items: readonly DirectItem[]) {
  if (items.some(item => item.phase === "confirmRelay")) return "请确认大文件的传输方式";
  if (items.some(item => item.phase === "failed")) return "请重试或移除失败的附件后再发送";
  if (items.some(item => item.phase === "paused")) return "请恢复或移除暂停的附件后再发送";
  return "传输完成后，附件会加入草稿";
}

/**
 * Composer 内的上传队列：展示当前会话尚未完成的直连优先 / 云中继回退任务。
 * 传输中、待确认中继、暂停或失败会阻止发送依赖附件的消息，同时不阻碍继续输入草稿或处理审批。
 */
export function DirectUploadQueue({
  items,
  nodeName,
  onPause,
  onResume,
  onCancel,
  onConfirmRelay,
  className,
}: {
  items: readonly DirectItem[];
  nodeName: string;
  onPause: (id: string) => void;
  onResume: (id: string) => void;
  onCancel: (id: string) => void;
  onConfirmRelay: (id: string) => void;
  className?: string;
}) {
  if (items.length === 0) return null;
  const targetLabel = nodeName ? `直连优先 · ${nodeName}` : "直连优先上传";
  return (
    <div className={cn("flex flex-col gap-2", className)} aria-label="设备直传上传队列">
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs text-foreground-subtle">
        <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">
          <ZapIcon aria-hidden className="size-3.5 shrink-0 text-brand" />
          <span className="truncate">{targetLabel}</span>
          <span className="tabular-nums text-foreground-subtle">({items.length})</span>
        </span>
        <span className="min-w-0 break-words text-foreground-subtle">{queueHint(items)}</span>
      </div>
      <div className="grid max-h-[32dvh] grid-cols-1 gap-2 overflow-y-auto sm:grid-cols-2">
        {items.map((item) => (
          <DirectTransferItem
            key={item.id}
            item={item}
            direction="upload"
            targetLabel={nodeName || undefined}
            onPause={() => onPause(item.id)}
            onResume={() => onResume(item.id)}
            onCancel={() => onCancel(item.id)}
            onConfirmRelay={() => onConfirmRelay(item.id)}
            className={item.phase === "confirmRelay" ? "sm:col-span-2" : undefined}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * 文件预览面板顶部的下载条：固定在正文滚动区之上，展示直连/中继状态、实测速率与大文件中继确认，就绪后一键保存到本机。
 */
export function DirectDownloadBanner({
  item,
  onPause,
  onResume,
  onCancel,
  onConfirmRelay,
  onSave,
}: {
  item: DirectItem;
  onPause: () => void;
  onResume: () => void;
  onCancel: () => void;
  onConfirmRelay: () => void;
  onSave: () => void;
}) {
  const isConfirmRelay = item.phase === "confirmRelay";
  const isRelay = item.route === "relay";

  return (
    <div className="shrink-0 border-b border-border bg-surface/60 px-3 py-2" aria-label="文件直传下载进度">
      <div className="mb-1 flex flex-wrap items-center gap-1.5 text-xs text-foreground-subtle">
        {isConfirmRelay ? (
          <>
            <CloudIcon aria-hidden className="size-3.5 shrink-0 text-warning" />
            <span>请选择下载方式</span>
          </>
        ) : isRelay ? (
          <>
            <CloudIcon aria-hidden className="size-3.5 shrink-0 text-foreground-subtle" />
            <span>GTools 云中继下载</span>
          </>
        ) : (
          <>
            <ArrowDownToLineIcon aria-hidden className="size-3.5 shrink-0 text-brand" />
            <span>设备直连优先下载</span>
          </>
        )}
      </div>
      <DirectTransferItem
        item={item}
        direction="download"
        onPause={onPause}
        onResume={onResume}
        onCancel={onCancel}
        onConfirmRelay={onConfirmRelay}
        onSave={onSave}
      />
    </div>
  );
}
