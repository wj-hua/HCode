/** 以短期地址提供 HTML 和项目内资源；页面在无宿主权限的沙箱中运行。 */
import { randomUUID } from "node:crypto";
import { openAsBlob } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { HTML_PREVIEW_SCHEME, type HtmlPreviewLease } from "../shared/htmlPreview.js";
import { CONTROL_CHARACTERS } from "./readTextFile.js";

// 桌面直接读取本机文件，远程还要收集静态依赖并传输，额度由入口决定。
const MIB = 1024 * 1024;
const LIMITS = {
  local: { html: 100 * MIB, resource: 50 * MIB },
  remote: { html: 2 * MIB, resource: 10 * MIB },
};
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".avif": "image/avif",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
};
/** 仅云端直连的隔离框架需要读取在框架内部创建的静态对象。 */
export function previewPolicy(direct = false) {
  const blobs = direct ? " blob:" : "";
  return [
    "default-src 'none'", "sandbox allow-scripts", "script-src 'self' 'unsafe-inline'" + blobs,
    "style-src 'self' 'unsafe-inline' https:" + blobs, "img-src 'self' data: blob: https:",
    "font-src 'self' data: https:" + blobs, "connect-src 'none'", "frame-src 'none'",
    "object-src 'none'", "base-uri 'self'", "form-action 'none'",
  ].join("; ");
}
const PREVIEW_CSP = previewPolicy();

function isInside(root: string, path: string): boolean {
  const child = relative(root, path);
  return !isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`);
}

function sizeError(size: number, limit: number): string {
  // 仅超出几个字节时不能把实际大小舍入为上限值。
  const rounded = (size / MIB).toFixed(2);
  const actual = Number(rounded) > limit / MIB ? `${rounded} MiB` : `${size} 字节`;
  return `文件大小为 ${actual}，超过 ${limit / MIB} MiB 预览上限`;
}

/** 签发地址前分块检查完整文本，解码器跨块保留未完成的 UTF-8 字符。 */
async function validateHtml(path: string, limit: number): Promise<string> {
  try {
    const file = await realpath(path);
    if (!/^\.html?$/i.test(extname(file))) throw new Error("该文件不是 HTML 页面");
    if (!(await stat(file)).isFile()) throw new Error("请选择普通 HTML 文件");
    const document = await openAsBlob(file);
    if (document.size > limit) throw new Error(sizeError(document.size, limit));
    const decoder = new TextDecoderStream("utf-8", { fatal: true });
    for await (const text of document.stream().pipeThrough(decoder)) {
      if (CONTROL_CHARACTERS.test(text)) throw new Error("HTML 含二进制控制字符，请检查文件内容");
    }
    return file;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ERR_ENCODING_INVALID_ENCODED_DATA") {
      throw new Error("HTML 编码无效，请用 UTF-8 保存后刷新", { cause: error });
    }
    if (code === "ENOENT" || code === "ENOTDIR") throw new Error("HTML 文件不存在，请检查路径", { cause: error });
    if (code === "EACCES" || code === "EPERM") throw new Error("无权读取 HTML，请检查文件权限", { cause: error });
    if (error instanceof DOMException && error.name === "NotReadableError") {
      throw new Error("无法读取 HTML，请检查文件和访问权限后刷新", { cause: error });
    }
    throw error;
  }
}

export class HtmlPreviewService {
  private readonly leases = new Map<string, { root: string }>();

  private readonly limits: typeof LIMITS[keyof typeof LIMITS];

  constructor(mode: keyof typeof LIMITS) {
    this.limits = LIMITS[mode];
  }

  /** 只接受用户打开的有界 HTML；相对资源限制在所属项目，项目外文件限制在同目录。 */
  async create(path: string, workspacePath?: string): Promise<HtmlPreviewLease> {
    const file = await validateHtml(path, this.limits.html);
    const workspace = workspacePath ? await realpath(workspacePath) : dirname(file);
    const root = isInside(workspace, file) ? workspace : dirname(file);
    const id = randomUUID();
    this.leases.set(id, { root });
    const resource = relative(root, file).split(sep).map(encodeURIComponent).join("/");
    return { id, url: `${HTML_PREVIEW_SCHEME}://${id}/${resource}` };
  }

  /** 关闭、刷新或切换文件后立即撤销地址，页面不能继续访问项目资源。 */
  release(id: string): void { this.leases.delete(id); }

  /** 协议请求不接受任意本机路径；穿越与符号链接在读取前再次检查真实路径。 */
  async respond(request: Request): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("仅允许读取预览资源", { status: 405 });
    const url = new URL(request.url);
    const lease = url.protocol === `${HTML_PREVIEW_SCHEME}:` ? this.leases.get(url.hostname) : undefined;
    if (!lease) return new Response("预览地址已失效，请刷新", { status: 404 });
    try { return await this.readResponse(url, lease.root, request.method === "HEAD"); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return new Response("预览资源不存在", { status: 404 });
      if (code === "EACCES" || code === "EPERM") return new Response("无权读取预览资源", { status: 403 });
      console.error("[HtmlPreview] 读取预览资源失败", error);
      return new Response("读取预览资源失败", { status: 500 });
    }
  }

  private async readResponse(url: URL, root: string, headOnly: boolean): Promise<Response> {
    let pathname: string;
    try { pathname = decodeURIComponent(url.pathname); }
    catch { return new Response("预览路径编码无效", { status: 400 }); }
    if (pathname.includes("\\") || pathname.includes("\0")) return new Response("预览路径无效", { status: 400 });
    const path = resolve(root, `.${pathname}`);
    if (!isInside(root, path)) return new Response("资源超出预览范围", { status: 403 });
    const file = await realpath(path);
    if (!isInside(root, file)) return new Response("资源超出预览范围", { status: 403 });
    const extension = extname(file).toLowerCase();
    const contentType = CONTENT_TYPES[extension];
    if (!contentType || !(await stat(file)).isFile()) return new Response("不支持的预览资源", { status: 403 });
    // 每次请求按当前文件重新核对上限。文件型 Blob 按需供给响应，避免整份拼接和复制。
    const limit = extension === ".html" || extension === ".htm" ? this.limits.html : this.limits.resource;
    const resource = await openAsBlob(file);
    if (resource.size > limit) return new Response(sizeError(resource.size, limit), { status: 413 });
    return new Response(headOnly ? null : resource, { headers: {
      "Content-Type": contentType, "Content-Security-Policy": PREVIEW_CSP,
      "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*", "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    } });
  }
}
