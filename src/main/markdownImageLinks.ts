// 只转换正文里的本地图片，回调返回 null 表示去掉该引用。代码和普通链接保持原文。
import { extname } from "node:path";

export const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".bmp": "image/bmp", ".ico": "image/x-icon", ".apng": "image/apng", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif", ".svg": "image/svg+xml" };

const INLINE_CODE = /(`+).*?\1(?!`)/g;
const IMAGE_LINK = /!\[([^\]\n]*)\]\((?:<([^>\n]+)>|([^\)\n]+))\)/g;

export function mapMarkdownImages(text: string, map: (source: string) => string | null): string {
  let fence: string | undefined;
  return text.split("\n").map(line => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) { fence = fence ? (marker.startsWith(fence[0]!) && marker.length >= fence.length ? undefined : fence) : marker; return line; }
    if (fence) return line;
    // 行内代码也是原文，避免把说明中的路径误当成真实图片引用。
    let result = "", start = 0;
    for (const code of line.matchAll(INLINE_CODE)) {
      result += mapImageLinks(line.slice(start, code.index), map) + code[0];
      start = code.index + code[0].length;
    }
    return result + mapImageLinks(line.slice(start), map);
  }).join("\n");
}

function mapImageLinks(line: string, map: (source: string) => string | null): string {
  return line.replace(IMAGE_LINK, (original, alt: string, angled: string | undefined, bare: string | undefined) => {
    const source = angled ?? bare!;
    if (!localImagePath(source)) return original;
    const mapped = map(source);
    if (mapped === null) return "";
    return mapped === source ? original : `![${alt}](${mapped})`;
  });
}

export function localImagePath(source: string): boolean {
  return !/^(https?:|data:|blob:)/i.test(source) && !!IMAGE_TYPES[extname(source).toLowerCase()];
}
