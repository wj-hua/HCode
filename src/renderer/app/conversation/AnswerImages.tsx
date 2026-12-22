// 提问卡片的图片作答部件，Codex 异步提问和对话内提问共用。只读取与展示图片，图片归属和提交由各卡片决定。
import { useRef, type ClipboardEvent, type DragEvent } from "react";
import { ImagePlusIcon } from "lucide-react";
import type { ImageInput } from "@hcode/shared/types";
import { Button } from "@/components/ui/button.js";
import { ImageAttachments } from "../ImageAttachments";
import { IMAGE_TYPES, MAX_IMAGE_BYTES, readImage } from "../composer/imageInput";

/** 卡片只收识图输入；其他文件仍走聊天输入框的附件流程。 */
async function readAnswerImage(file: File): Promise<ImageInput> {
  if (!IMAGE_TYPES.includes(file.type)) throw new Error(`这里只支持 PNG、JPEG、GIF 和 WebP 图片：${file.name}`);
  if (file.size > MAX_IMAGE_BYTES) throw new Error(`图片超过 5MB：${file.name}`);
  return readImage(file);
}

/** 逐个读取，部分失败不影响其余图片；error 为空串表示全部成功。 */
export async function readAnswerImages(files: readonly File[]): Promise<{ images: ImageInput[]; error: string }> {
  const results = await Promise.allSettled(files.map(readAnswerImage));
  const images = results.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
  const failures = results.flatMap(result => result.status === "rejected"
    ? [result.reason instanceof Error ? result.reason.message : String(result.reason)] : []);
  return { images, error: failures.join("\n") };
}

/** 粘贴和拖入只接管带文件的事件，普通文字仍由输入框处理。 */
export function answerImageDropHandlers(onFiles: (files: File[]) => void) {
  const take = (event: ClipboardEvent | DragEvent, files: File[]) => {
    if (!files.length) return;
    event.preventDefault();
    onFiles(files);
  };
  return {
    onPaste: (event: ClipboardEvent) => take(event, [...event.clipboardData.files]),
    onDragOver: (event: DragEvent) => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); },
    onDrop: (event: DragEvent) => take(event, [...event.dataTransfer.files]),
  };
}

export function AddImageButton({ disabled, reading, onFiles }: {
  disabled: boolean; reading: boolean; onFiles: (files: File[]) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <input ref={inputRef} type="file" accept={IMAGE_TYPES.join(",")} multiple hidden onChange={event => {
        const picked = [...(event.target.files ?? [])];
        event.target.value = "";
        onFiles(picked);
      }} />
      <Button type="button" variant="ghost" size="sm" disabled={disabled || reading} onClick={() => inputRef.current?.click()}>
        <ImagePlusIcon aria-hidden="true" className="size-4" />{reading ? "正在读取…" : "添加图片"}
      </Button>
    </>
  );
}

/** 限高滚动，内边距给缩略图的移除按钮留位置。 */
export function AnswerThumbnails({ images, onRemove }: { images: readonly ImageInput[]; onRemove?: (index: number) => void }) {
  if (!images.length) return null;
  return (
    <div className="max-h-24 shrink-0 overflow-y-auto px-1 pt-3 pr-3">
      <ImageAttachments images={images.map(image => ({ src: `data:${image.mimeType};base64,${image.data}`, name: image.name ?? "图片" }))} onRemove={onRemove} />
    </div>
  );
}
