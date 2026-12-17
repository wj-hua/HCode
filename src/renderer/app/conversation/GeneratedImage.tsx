// Codex 生成图片作为正文展示。同轮原图共用预览器，修改和重试仅填入所属会话草稿。
import type { AssistantTextRow, ConversationRow } from "@zcode/shared/zcode-protocol-v4";
import { CopyIcon, DownloadIcon, FolderOpenIcon, ImageOffIcon, LoaderCircleIcon, PencilIcon } from "lucide-react";
import { useRef, useState } from "react";
import { ImagePreviewDialog, useImageDownload } from "@/components/ai-elements/image-preview-dialog.js";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { hcode, isRemote } from "../bridge";
import { useAppStore } from "../store/appStore";
import { restoreImage } from "../store/messageAttachments";
import { ActionButton } from "./ActionButton";

interface GeneratedImageProps {
  row: AssistantTextRow;
  turnRows: readonly ConversationRow[];
  composerViewId?: string;
}

/** 剪贴板统一使用无损 PNG，按图片原始尺寸绘制，避免复制到缩放后的预览。 */
async function copyImage(image: HTMLImageElement) {
  if (!image.naturalWidth) throw new Error("图片尚未载入，请稍后复制");
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext("2d");
  if (!context || !navigator.clipboard?.write) throw new Error("当前环境无法复制图片，请保存原图");
  context.drawImage(image, 0, 0);
  const png = new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("图片编码失败")), "image/png");
  });
  await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
  toast("已复制图片");
}

/** 异步取图期间可能已切换标签页，禁止把附件追加到其他会话或覆盖正在恢复的消息。 */
async function appendToDraft(viewId: string, text: string, src?: string) {
  const image = src ? await restoreImage(src, "生成图片") : undefined;
  if (src && !image) throw new Error("无法读取原图");
  const state = useAppStore.getState();
  if (state.activeViewId !== viewId || state.composerPrefill) throw new Error("输入框已切换，请返回原会话重试");
  useAppStore.setState({ composerPrefill: { viewId, append: true, text, images: image ? [image] : [], files: [] } });
  toast(image ? "原图已添加到输入框，请描述修改要求" : "重试请求已填入输入框，请确认后发送");
}

async function revealImage(path: string) {
  const info = await hcode.invoke("fs:stat", path);
  if (!info?.exists || info.isDirectory) throw new Error("原文件已移动或删除，可重新保存图片");
  await hcode.invoke("app:showInFinder", path);
}

export function GeneratedImage({ row, turnRows, composerViewId }: GeneratedImageProps) {
  const [preview, setPreview] = useState(false);
  const [failedSource, setFailedSource] = useState<string>();
  const [busy, setBusy] = useState(false);
  const image = useRef<HTMLImageElement>(null);
  const items = turnRows.flatMap(candidate => {
    if (candidate.kind !== "assistantText" || !candidate.generatedImage?.ref) return [];
    return [{ src: candidate.generatedImage.ref, alt: "生成图片", rowId: candidate.rowId }];
  });
  const index = items.findIndex(item => item.rowId === row.rowId);
  const active = items[index];
  const { downloadActiveImage, isDownloading } = useImageDownload(active);
  const path = row.generatedImage?.savedPath;

  const perform = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      toast(error instanceof Error ? error.message : "图片操作失败", { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  if (row.state === "streaming") {
    return <div role="status" className="flex items-center gap-2 py-3 text-ui-base text-foreground-subtle">
      <LoaderCircleIcon aria-hidden className="size-4 motion-safe:animate-spin" />{row.text}
    </div>;
  }

  const failed = active && failedSource === active.src;
  if (!active || failed) {
    const prompt = turnRows.findLast(candidate => candidate.kind === "userInput" && candidate.rowId < row.rowId);
    const request = prompt?.kind === "userInput" ? prompt.text : "";
    return <div role="status" className="flex flex-wrap items-center gap-2 py-2 text-ui-sm text-foreground-subtle">
      <ImageOffIcon aria-hidden className="size-4" />
      {failed ? "图片加载失败" : row.text}
      {failed && <Button size="sm" variant="outline" onClick={() => setFailedSource(undefined)}>重新加载</Button>}
      {composerViewId && <Button size="sm" variant="outline" disabled={busy} onClick={() => void perform(() =>
        appendToDraft(composerViewId, ["请按原要求重新生成图片。", request].filter(Boolean).join("\n"))
      )}>准备重试</Button>}
    </div>;
  }

  return (
    <figure className="group/image relative w-fit max-w-full">
      <button type="button" className="block max-w-full cursor-zoom-in overflow-hidden rounded-xl border border-border focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`放大查看生成图片，第 ${index + 1} 张，共 ${items.length} 张`} onClick={() => setPreview(true)}>
        <img ref={image} src={active.src} alt={active.alt} loading="lazy" decoding="async"
          className="block max-h-[65vh] max-w-full object-contain" onError={() => setFailedSource(active.src)} />
      </button>
      <figcaption className="mt-1 flex flex-wrap items-center gap-1 text-foreground-subtle opacity-0 motion-safe:transition-opacity group-hover/image:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
        {composerViewId && <ActionButton label="继续修改" hint="将原图添加到输入框" icon={PencilIcon} disabled={busy}
          onClick={() => void perform(() => appendToDraft(composerViewId, "", active.src))} />}
        <ActionButton label="复制图片" icon={CopyIcon} disabled={busy} onClick={() => void perform(() => copyImage(image.current!))} />
        <ActionButton label="保存图片" icon={DownloadIcon} disabled={isDownloading} onClick={downloadActiveImage} />
        {!isRemote && path && <ActionButton label="在 Finder 中显示" icon={FolderOpenIcon} disabled={busy}
          onClick={() => void perform(() => revealImage(path))} />}
      </figcaption>
      {preview && <ImagePreviewDialog open initialIndex={index} items={items} onOpenChange={setPreview} />}
    </figure>
  );
}
