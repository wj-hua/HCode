/**
 * HC3 云会话附件直连优先与普通云上传通道切换控件。
 * 职责：在支持设备直传的云会话中，按钮简洁展示当前通道与连接态，展开面板后展示目标设备名、实时直连状态与通道切换选项。
 * 边界：仅由 Composer 在 useDirectFiles().enabled 为 true 时渲染；不触发文件读取，仅在用户主动点击重试时调用 onProbeDirect。
 */
import { ChevronDownIcon, CloudUploadIcon, LaptopIcon, RefreshCwIcon, ZapIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { cn } from "@/components/lib/utils.js";
import type { DirectLinkPhase, DirectLinkStatus } from "./useDirectFiles";

export type DirectUploadChannel = "direct" | "cloud";

export interface DirectTransferChannelControlProps {
  channel: DirectUploadChannel;
  nodeName: string;
  directStatus: DirectLinkStatus;
  narrow: boolean;
  onChannelChange: (channel: DirectUploadChannel) => void;
  onProbeDirect?: () => void;
  onCloseAutoFocus: (event: Event) => void;
}

function statusDotClass(phase: DirectLinkPhase): string {
  switch (phase) {
    case "connected":
      return "bg-success";
    case "connecting":
      return "bg-brand animate-pulse motion-reduce:animate-none";
    case "fallback":
      return "bg-warning";
    case "idle":
    case "unsupported":
      return "bg-foreground-subtlest";
  }
}

function statusBadgeClass(phase: DirectLinkPhase): string {
  switch (phase) {
    case "connected":
      return "text-success";
    case "connecting":
      return "text-brand";
    case "fallback":
      return "text-warning";
    case "idle":
    case "unsupported":
      return "text-foreground-subtle";
  }
}

/**
 * 工具栏附件通道选择器：统一控制点选、粘贴与拖入文件的分流策略。
 * 按钮固定显示简短通道文案，点击展开后查看目标设备名、直连状态并可切换通道或重试直连。
 */
export function DirectTransferChannelControl({
  channel,
  nodeName,
  directStatus,
  narrow,
  onChannelChange,
  onProbeDirect,
  onCloseAutoFocus,
}: DirectTransferChannelControlProps) {
  const targetName = nodeName || "当前节点";
  const isDirect = channel === "direct";
  const canProbe = Boolean(onProbeDirect && (directStatus.phase === "idle" || directStatus.phase === "fallback"));
  const triggerAriaLabel = isDirect
    ? `附件方式：直连优先，目标设备 ${targetName}，${directStatus.label}。点击查看直连状态与切换通道`
    : `附件方式：普通云上传，目标设备 ${targetName}（直连状态：${directStatus.label}）。点击查看或切换`;
  const tooltipTitle = isDirect
    ? `直连优先 · ${targetName}（${directStatus.label}，点击查看详情或切换）`
    : `普通云上传 · ${targetName}（点此查看直连状态或切回直连优先）`;

  return (
    <DropdownMenu>
      <ControlHintTooltip title={tooltipTitle}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label={triggerAriaLabel}
            className={cn(
              "gap-1 rounded-lg px-2 text-ui-base",
              narrow ? "h-6 px-1.5 text-ui-xs" : "h-7",
              isDirect ? "text-brand hover:text-brand" : "text-foreground-subtle hover:text-foreground",
            )}
          >
            {isDirect ? <ZapIcon className="size-3.5 shrink-0" /> : <CloudUploadIcon className="size-3.5 shrink-0" />}
            <span className="truncate">{isDirect ? "直连优先" : "普通云上传"}</span>
            {isDirect ? (
              <span
                aria-hidden="true"
                className={cn("size-1.5 shrink-0 rounded-full", statusDotClass(directStatus.phase))}
              />
            ) : null}
            <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" />
          </Button>
        </DropdownMenuTrigger>
      </ControlHintTooltip>
      <DropdownMenuContent
        side="top"
        align="start"
        sideOffset={4}
        className="w-80 max-w-[calc(100vw-2rem)]"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        {/* 顶部集中展示目标设备名与实时直连状态，避免把长设备名挤进底部按钮行 */}
        <div className="flex flex-col gap-1.5 px-2 py-2" data-direct-status-summary>
          <div className="flex min-w-0 items-center justify-between gap-2">
            <span className="inline-flex min-w-0 items-center gap-1.5 text-ui-sm font-medium text-foreground">
              <LaptopIcon aria-hidden="true" className="size-3.5 shrink-0 text-foreground-subtle" />
              <span className="truncate" title={targetName}>{targetName}</span>
            </span>
            <span className={cn("inline-flex shrink-0 items-center gap-1.5 text-xs font-medium", statusBadgeClass(directStatus.phase))}>
              <span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", statusDotClass(directStatus.phase))} />
              <span role="status">{directStatus.label}</span>
            </span>
          </div>
          <div className="flex items-start justify-between gap-2">
            <p className="min-w-0 text-xs leading-snug text-foreground-subtle">
              {isDirect ? directStatus.detail : `已选普通云上传。${directStatus.detail}`}
            </p>
            {canProbe ? (
              <button
                type="button"
                className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium text-brand hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => onProbeDirect?.()}
              >
                <RefreshCwIcon aria-hidden="true" className="size-3 shrink-0" />
                <span>{directStatus.phase === "fallback" ? "重试直连" : "检测直连"}</span>
              </button>
            ) : null}
          </div>
        </div>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>附件传输方式</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={channel}
          onValueChange={(value) => onChannelChange(value as DirectUploadChannel)}
        >
          <DropdownMenuRadioItem value="direct" className="min-h-14 items-start gap-2.5 py-2">
            <ZapIcon className="mt-0.5 size-4 shrink-0 text-brand" />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="font-medium text-foreground">直连优先（默认）</span>
              <span className="text-ui-sm leading-snug text-foreground-subtle">
                普通文件和超过 5 MB 的图片优先直连传到 {targetName}（单文件最大 8 GiB）。直连未通或中断时，20 MiB 以内自动改走云中继，超过 20 MiB 需单次确认，恢复直连后自动切回。
              </span>
            </span>
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="cloud" className="min-h-14 items-start gap-2.5 py-2">
            <CloudUploadIcon className="mt-0.5 size-4 shrink-0 text-foreground-subtle" />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="font-medium text-foreground">普通云上传</span>
              <span className="text-ui-sm leading-snug text-foreground-subtle">
                沿用原普通云上传入口，图片上限 5 MB，其他附件上限 20 MB。
              </span>
            </span>
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <p className="px-2 py-1.5 text-xs leading-relaxed text-foreground-subtle">
          5 MB 以内的常见图片仍随消息发送，供 AI 识图；选取、粘贴与拖入均遵循上述方式。
        </p>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
