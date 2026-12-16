/** 从协议请求验证本机 PDF 的大小、类型和单文件授权边界。 */
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { PdfPreviewService } from "../pdfPreview.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "hcode-pdf-preview-"));
  directories.push(root);
  const file = join(root, "热区 #1.PDF");
  await writeFile(file, "%PDF-1.7\n");
  return { file, service: new PdfPreviewService() };
}

it("超过高亮上限的 PDF 可完整读取，地址不能改读同目录文件或在关闭后复用", async () => {
  const { file, service } = await fixture();
  const bytes = 256 * 1024 + 1;
  await truncate(file, bytes);
  const url = await service.create(file);
  const request = new Request(url + "#navpanes=0");
  const response = service.respond(request)!;
  expect(response.headers.get("content-type")).toBe("application/pdf");
  expect((await response.arrayBuffer()).byteLength).toBe(bytes);
  expect(service.respond(new Request(new URL("other.pdf", url)))).toBeUndefined();
  expect(service.respond(new Request(url, { method: "POST" }))?.status).toBe(405);
  service.release(url);
  expect(service.respond(request)).toBeUndefined();
});

it("支持恰好 64 MiB，超过上限时拒绝创建地址", async () => {
  const { file, service } = await fixture();
  const limit = 64 * 1024 * 1024;
  await truncate(file, limit);
  const url = await service.create(file);
  const head = service.respond(new Request(url, { method: "HEAD" }))!;
  expect(head.headers.get("content-length")).toBe(String(limit));
  expect(head.body).toBeNull();
  await truncate(file, limit + 1);
  await expect(service.create(file)).rejects.toThrow("64 MiB");
});

it("拒绝非 PDF 扩展名及冒用扩展名的 HTML", async () => {
  const { file, service } = await fixture();
  await writeFile(file + ".txt", "%PDF-1.7");
  await expect(service.create(file + ".txt")).rejects.toThrow("PDF");
  await writeFile(file, "<html>不是 PDF</html>");
  await expect(service.create(file)).rejects.toThrow("PDF");
});
