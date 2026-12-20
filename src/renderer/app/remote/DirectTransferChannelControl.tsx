/**
 * HC3 云会话附件直连优先与普通云上传通道切换控件。
 * 职责：在支持设备直传的云会话中，默认展示直连优先（含小文件自动回退云中继与大文件确认中继规则），并允许显式切换原普通云上传，同时说明小图保留 AI 识图输入。
 * 边界：仅由 Composer 在 useDirectFiles().enabled 为 true 时渲染；不触发文件读取或网络请求。
 */
import { ChevronDownIcon, CloudUploadIcon, ZapIcon } from "lucide-react";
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

export type DirectUploadChannel = "direct" | "cloud";

export interface DirectTransferChannelControlProps {
  channel: DirectUploadChannel;
  nodeName: string;
  narrow: boolean;
  onChannelChange: (channel: DirectUploadChannel) => void;
  onCloseAutoFocus: (event: Event) => void;
}

/**
 * 工具栏附件通道选择器：统一控制点选、粘贴与拖入文件的分流策略。
 * 手机窄屏自动收紧文案防止挤压模型与发送按钮；关闭后通过 onCloseAutoFocus 归还输入焦点。
 */
export function DirectTransferChannelControl({
  channel,
  nodeName,
  narrow,
  onChannelChange,
  onCloseAutoFocus,
}: DirectTransferChannelControlProps) {
  const targetName = nodeName || "当前节点";
  const isDirect = channel === "direct";
  const triggerAriaLabel = isDirect
    ? `附件方式：直连优先传给 ${targetName}（直连不可用时 20 MiB 以内自动云中继，超限需确认；5 MB 以内图片保留识图输入）`
    : "附件方式：普通云上传（保留 5 MB 图片与 20 MB 附件上限）";
  const tooltipTitle = isDirect
    ? `默认直连优先传给 ${targetName}（断连时 ≤20 MiB 自动云中继，超限需确认；点此可切回普通云上传）`
    : "当前为普通云上传（≤20 MB），点此可切回直连优先";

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
              "h-7 gap-1 rounded-lg px-2 text-ui-base",
              narrow && "px-1.5 text-xs",
              isDirect ? "text-brand hover:text-brand" : "text-foreground-subtle hover:text-foreground",
            )}
          >
            {isDirect ? <ZapIcon className="size-3.5 shrink-0" /> : <CloudUploadIcon className="size-3.5 shrink-0" />}
            <span className={cn("truncate", narrow ? "max-w-14" : "max-w-40")}>
              {isDirect ? (narrow ? "直连优先" : `直连优先 · ${targetName}`) : narrow ? "云传" : "普通云上传"}
            </span>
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
        <DropdownMenuLabel>附件传输方式</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={channel}
          onValueChange={(value) => onChannelChange(value as DirectUploadChannel)}
        >
          <DropdownMenuRadioItem value="direct" className="min-h-14 items-start gap-2.5 py-2">
            <ZapIcon className="mt-0.5 size-4 shrink-0 text-brand" />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="font-medium text-foreground">直连优先 · {targetName}（默认）</span>
              <span className="text-ui-sm leading-snug text-foreground-subtle">
                普通文件和超过 5 MB 的图片优先直连传到这台电脑（单文件最大 8 GiB）。直连未通或中断时，20 MiB 以内自动改走云中继，超过 20 MiB 需单次确认，恢复直连后自动切回。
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
