// 输入框上方的待发送队列与等待投递的插话：文案照 ZCode chat.queue.*。
import type { CSSProperties } from "react";
import { CornerDownLeftIcon, LoaderIcon, PaperclipIcon, PencilIcon, PlayIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { formatByteSize, formatTransferRate, RouteBadge } from "../remote/DirectTransferStatus";
import { useAppStore, type Conversation, type QueuedMessage } from "../store/appStore";
import { canSteer } from "../store/turnSteerActions";

const PAUSED_TEXT = {
  stopped: "由于你中断了当前响应，队列已暂停",
  error: "由于当前响应出错，队列已暂停（内容未丢失）",
} as const;

export function QueuedMessages({
  conversation,
  onEdit,
}: {
  conversation: Conversation;
  onEdit: (item: QueuedMessage) => void;
}) {
  const { queue, steering = [] } = conversation;
  if (queue.length === 0 && steering.length === 0) return null;

  return (
    <div className="mb-2 flex flex-col gap-2">
      {steering.length > 0 ? <SteeringMessages steering={steering} /> : null}
      {queue.length > 0 ? <QueueList conversation={conversation} onEdit={onEdit} /> : null}
    </div>
  );
}

function QueueList({ conversation, onEdit }: { conversation: Conversation; onEdit: (item: QueuedMessage) => void }) {
  const removeQueued = useAppStore((state) => state.removeQueued);
  const resumeQueue = useAppStore((state) => state.resumeQueue);
  const steerQueued = useAppStore((state) => state.steerQueued);
  const { queue, queuePaused } = conversation;

  return (
    <div className="rounded-xl border border-border bg-background px-3 py-2 text-ui-sm">
      <div className="flex items-center gap-2 text-foreground-subtle">
        <span className="flex-1">待发送消息（{queue.length}）</span>
        {queuePaused ? (
          <>
            <span className="text-warning">{PAUSED_TEXT[queuePaused]}</span>
            <ControlHintTooltip title="继续按顺序自动发送队列中的内容">
              <Button type="button" variant="ghost" size="sm" className="h-6 gap-1 px-2" onClick={resumeQueue}>
                <PlayIcon className="size-3" />
                继续
              </Button>
            </ControlHintTooltip>
          </>
        ) : null}
      </div>
      <ul className="mt-1 flex flex-col">
        {queue.map((item) => {
          const attachments = item.images.length + item.files.length;
          return (
            <li key={item.id} className="group flex items-center gap-2 rounded-md py-0.5">
              <span className="min-w-0 flex-1 truncate text-foreground" title={item.text}>
                {item.text.trim().split("\n")[0] || "（仅附件）"}
              </span>
              {attachments > 0 ? (
                <span className="flex shrink-0 items-center gap-0.5 text-foreground-subtlest">
                  <PaperclipIcon className="size-3" />
                  {attachments}
                </span>
              ) : null}
              {canSteer(conversation, item.text) ? (
                <ControlHintTooltip title="立即插话" description="不等本轮结束，直接插入当前回合">
                  <Button type="button" variant="ghost" size="icon-sm" aria-label="立即插话" onClick={() => steerQueued(item.id)}>
                    <CornerDownLeftIcon />
                  </Button>
                </ControlHintTooltip>
              ) : null}
              <ControlHintTooltip title="编辑">
                <Button type="button" variant="ghost" size="icon-sm" aria-label="编辑" onClick={() => onEdit(item)}>
                  <PencilIcon />
                </Button>
              </ControlHintTooltip>
              <ControlHintTooltip title="移除待发送消息">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label="移除待发送消息"
                  onClick={() => removeQueued(item.id)}
                >
                  <XIcon />
                </Button>
              </ControlHintTooltip>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** 已提交、等待 CLI 并入当前回合的插话；Claude 要到下一个工具间隙才投递。 */
function SteeringMessages({ steering }: { steering: QueuedMessage[] }) {
  return (
    <ul className="flex flex-col gap-1.5 rounded-xl border border-border bg-background px-3 py-2 text-ui-sm" aria-live="polite">
      {steering.map((item) => {
        const upload = item.uploadProgress;
        const percent = upload && upload.total > 0
          ? Math.min(99, Math.max(0, Math.round((upload.loaded / upload.total) * 100)))
          : 0;
        const statusLabel = !upload
          ? "正在插话"
          : upload.phase === "connecting"
            ? "正在连接…"
            : upload.phase === "processing"
              ? "正在送达电脑…"
              : `上传图片 ${percent}%`;
        const rate = upload?.phase === "uploading" ? formatTransferRate(upload.bytesPerSecond) : null;
        return (
          <li key={item.id} className="flex flex-col gap-1 py-0.5 text-foreground-subtle">
            <div className="flex min-w-0 items-center gap-2">
              <LoaderIcon className="size-3 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden />
              <span className="shrink-0 font-medium tabular-nums">{statusLabel}</span>
              {upload ? <RouteBadge route={upload.route === "direct" ? "direct" : "relay"} family={upload.family} /> : null}
              <span className="min-w-0 flex-1 truncate text-foreground" title={item.text}>
                {item.text.trim().split("\n")[0] || (item.images.length ? `（${item.images.length} 张图片）` : "（仅附件）")}
              </span>
              {upload && upload.total > 0 ? (
                <span className="shrink-0 text-xs tabular-nums text-foreground-subtlest">
                  {rate ? `${rate} · ` : ""}
                  {formatByteSize(upload.loaded)} / {formatByteSize(upload.total)}
                </span>
              ) : null}
            </div>
            {upload ? (
              <progress
                aria-label={`插话图片上传进度 ${statusLabel}`}
                value={upload.phase === "uploading" ? percent : undefined}
                max={100}
                className="hcode-progress h-1 w-full"
                style={{ "--progress-bar-fill": "var(--color-brand)" } as CSSProperties}
              />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
