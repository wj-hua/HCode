/** 本机 PDF 复用隔离预览协议。每个地址只授予单个文档的读取权，不开放相对资源。 */
import { randomUUID } from "node:crypto";
import { openAsBlob } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import { HTML_PREVIEW_SCHEME } from "../shared/htmlPreview.js";

const MAX_PDF_BYTES = 64 * 1024 * 1024;
const PDF_SIGNATURE = "%PDF-";

export class PdfPreviewService {
  private readonly documents = new Map<string, Blob>();

  /** 先检查真实文件和文件头。文件型 Blob 按需读取，避免大文档经 IPC 整份复制。 */
  async create(path: string): Promise<string> {
    const file = await realpath(path);
    if (extname(file).toLowerCase() !== ".pdf" || !(await stat(file)).isFile()) {
      throw new Error("请选择 PDF 文件。");
    }
    const document = await openAsBlob(file, { type: "application/pdf" });
    if (document.size > MAX_PDF_BYTES) throw new Error("PDF 超过 64 MiB 预览上限，请用默认应用打开。");
    if (await document.slice(0, PDF_SIGNATURE.length).text() !== PDF_SIGNATURE) {
      throw new Error("PDF 文件头无效，请检查文件是否完整。");
    }
    const url = `${HTML_PREVIEW_SCHEME}://${randomUUID()}/${encodeURIComponent(basename(file))}`;
    this.documents.set(url, document);
    return url;
  }

  /** 关闭、切换和刷新时撤销原地址。 */
  release(url: string): void { this.documents.delete(url); }

  /** 只忽略阅读器的页码等片段参数，未命中时交回 HTML 协议处理。 */
  respond(request: Request): Response | undefined {
    const url = new URL(request.url);
    url.hash = "";
    const document = this.documents.get(url.href);
    if (!document) return undefined;
    if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
    return new Response(request.method === "HEAD" ? null : document, { headers: {
      "Content-Type": document.type, "Content-Length": String(document.size),
      "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store",
    } });
  }
}
