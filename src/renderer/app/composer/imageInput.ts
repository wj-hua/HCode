// 识图输入的格式、大小限制与读取，输入框和 Codex 异步提问卡片共用。只负责把浏览器文件转成 ImageInput，不处理上传。
import type { ImageInput } from "@hcode/shared/types";

// 三个 CLI 的模型都支持的图片格式；5MB 是 Claude API 的单图上限
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** 提问的原生回复要求答案为文字；只附图片时用它指向随后的图片。 */
export const IMAGE_ONLY_ANSWER = "见附图";

/** 调用前须按 IMAGE_TYPES 和 MAX_IMAGE_BYTES 校验；读取失败时拒绝并保留浏览器给出的原因。 */
export function readImage(file: File): Promise<ImageInput> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      resolve({ data: url.slice(url.indexOf(",") + 1), mimeType: file.type, name: file.name || "图片" });
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
