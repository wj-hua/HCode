// 将 Codex imageGeneration 转为可回放的图片正文。只读原生生成目录，不从普通消息推断文件权限。
import type { AssistantTextRow } from "@zcode/shared/zcode-protocol-v4";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { mapMarkdownImages } from "../../markdownImageLinks.js";
import { isRecord, localImageAttachment, MAX_LOCAL_IMAGE_BYTES } from "../rowProjectorBase.js";
import type { CodexItem } from "./codexProjector.js";

type ImageContent = Pick<AssistantTextRow, "text" | "state" | "generatedImage">;

/** 历史可能只剩 savedPath。限定真实路径，避免把任意会话路径读进图片响应。 */
function generatedFile(path: string) {
  const root = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "generated_images");
  if (!path.startsWith(root + sep) || path.includes("\0")) return;
  try {
    const file = realpathSync(path);
    if (file.startsWith(realpathSync(root) + sep) && statSync(file).isFile()) return file;
  } catch (error) {
    if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
  }
}

/** 按图片头判定实际格式；禁止把 CLI 返回值直接用作远程 URL 或 HTML。 */
function imageRef(data: string) {
  if (!data || data.length > Math.ceil(MAX_LOCAL_IMAGE_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return;
  if (Buffer.byteLength(data, "base64") > MAX_LOCAL_IMAGE_BYTES) return;
  const header = Buffer.from(data.slice(0, 16), "base64");
  if (header.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "data:image/png;base64," + data;
  if (header.subarray(0, 3).toString("hex") === "ffd8ff") return "data:image/jpeg;base64," + data;
  if (header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WEBP") return "data:image/webp;base64," + data;
}

/** 历史的进行中条目也会走完成入口，只有终态才能显示原图或失败原因。 */
export function codexImage(item: CodexItem, started: boolean): ImageContent {
  if (started || item.status === "inProgress") return { generatedImage: {}, state: "streaming", text: "正在生成图片…" };
  if (item.status !== "completed") {
    const reason = isRecord(item.failure) ? item.failure.message : item.failure;
    const text = typeof reason === "string" && reason ? "图片生成失败，" + reason : "图片生成失败";
    return { generatedImage: {}, state: "failed", text };
  }
  const savedPath = typeof item.savedPath === "string" ? generatedFile(item.savedPath) : undefined;
  let ref = typeof item.result === "string" ? imageRef(item.result) : undefined;
  if (!ref && savedPath) {
    const local = localImageAttachment(savedPath);
    if (local) ref = imageRef(local.ref.slice(local.ref.indexOf(",") + 1));
  }
  if (!ref) return { generatedImage: {}, state: "failed", text: "无法读取生成图片，请检查原文件、图片格式和 20 MiB 大小限制" };
  return { generatedImage: { ref, savedPath }, state: "complete", text: "已生成图片" };
}

/** 只移除同轮已经展示的原图，保留普通下载链接和 Markdown 示例。 */
export function withoutGeneratedImages(text: string, paths: ReadonlySet<string>) {
  if (!paths.size || !text.includes("![")) return text;
  return mapMarkdownImages(text, source => {
    try {
      const path = source.startsWith("file:") ? fileURLToPath(source) : decodeURIComponent(source);
      return isAbsolute(path) && paths.has(resolve(path)) ? null : source;
    } catch (error) {
      if (error instanceof URIError || error instanceof TypeError) return source;
      throw error;
    }
  });
}
