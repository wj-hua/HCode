/**
 * 远程端带图片发送时的实时上传进度卡片。
 * 职责：在输入框内展示图片经直连或云端上传的阶段、百分比、容量、速率与可取消入口。
 * 边界：仅展示发送中上传态，不持有网络请求或状态持久化；取消由调用方通过 AbortController 控制。
 */
import type { CSSProperties } from "react";
import { CloudUploadIcon, LoaderIcon, XIcon, ZapIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { formatByteSize, formatTransferRate } from "./DirectTransferStatus";
import type { SendingUploadState } from "../store/appStore";

function calcSubmitPercent(upload: SendingUploadState): number {
  if (upload.phase === "processing") return 100;
  if (upload.total <= 0) return 0;
  return Math.min(99, Math.max(0, Math.round((upload.loaded / upload.total) * 100)));
}

function submitStatusLabel(upload: SendingUploadState, percent: number): string {
  const count = upload.imageCount;
  const target = count > 1 ? `${count} 张图片` : "图片";
  switch (upload.phase) {
    case "connecting":
      return `正在连接电脑准备发送${target}…`;
    case "uploading":
      return `正在发送${target} ${percent}%`;
    case "processing":
      return "图片已上传，正在发送给电脑…";
  }
}

export function RemoteSubmitProgressCard({
  upload,
  nodeName,
  onCancel,
}: {
  upload: SendingUploadState;
  nodeName?: string;
  onCancel?: () => void;
}) {
  const percent = calcSubmitPercent(upload);
  const label = submitStatusLabel(upload, percent);
  const rate = upload.phase === "uploading" ? formatTransferRate(upload.bytesPerSecond) : null;
  const sizeDetail = upload.total > 0
    ? `${formatByteSize(Math.min(upload.total, upload.loaded))} / ${formatByteSize(upload.total)}`
    : null;
  const isDirect = upload.route === "direct";
  const indeterminate = upload.phase !== "uploading" || upload.total <= 0;

  return (
    <div
      role="status"
      aria-live="polite"
      data-remote-submit-progress
      className="flex min-w-0 flex-col gap-2 rounded-xl border border-brand/30 bg-background px-3 py-2 text-ui-sm"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <LoaderIcon aria-hidden className="size-4 shrink-0 animate-spin text-brand motion-reduce:animate-none" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-medium tabular-nums text-foreground">{label}</span>
              <span
                className={
                  isDirect
                    ? "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded bg-surface px-1.5 py-0.5 text-[11px] font-medium text-brand"
                    : "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded bg-surface px-1.5 py-0.5 text-[11px] font-medium text-foreground-subtle"
                }
              >
                {isDirect ? <ZapIcon aria-hidden className="size-3 shrink-0" /> : <CloudUploadIcon aria-hidden className="size-3 shrink-0" />}
                <span>{isDirect ? (nodeName ? `直连 · ${nodeName}` : "直连") : "云端上传"}</span>
              </span>
            </div>
            {(rate || sizeDetail) ? (
              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs tabular-nums text-foreground-subtle">
                {rate ? <span className="font-medium">{rate}</span> : null}
                {sizeDetail ? <span>{sizeDetail}</span> : null}
              </div>
            ) : null}
          </div>
        </div>
        {upload.cancellable && onCancel ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onCancel}
            aria-label="取消发送图片"
            className="h-7 shrink-0 gap-1 rounded-lg px-2 text-xs text-foreground-subtle hover:text-foreground max-sm:h-9 max-sm:px-2.5"
          >
            <XIcon className="size-3.5" />
            <span>取消</span>
          </Button>
        ) : null}
      </div>
      <progress
        aria-label={label}
        value={indeterminate ? undefined : percent}
        max={100}
        className="hcode-progress h-1.5 w-full"
        style={{ "--progress-bar-fill": "var(--color-brand)" } as CSSProperties}
      />
    </div>
  );
}
