// 从远程资源边界核对关联工作树，只能预览会话点名的页面和其中引用的资源。
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { RemoteHtmlPreview, HTML_RESOURCE_PATH } from "../remoteHtmlPreview.js";
import { previewShell } from "../previewShell.js";
import { readMarkdownImage } from "../markdownImages.js";

it("允许实际 Git 工作树中的会话产物，拒绝其他仓库、未引用页面和链接逃逸", async () => {
  // 不放在系统临时目录内，避免临时产物授权掩盖跨工作树错误。
  const root = await mkdtemp(join(process.cwd(), ".preview-worktrees-"));
  const project = join(root, "project");
  const linked = join(root, "linked");
  const other = join(root, "other");
  try {
    await mkdir(project);
    await mkdir(other);
    execFileSync("git", ["init", "-q", "-b", "main", project]);
    execFileSync("git", ["-C", project, "worktree", "add", "-q", "--orphan", "-b", "design", linked]);
    const entry = join(linked, "index.html");
    const picture = join(linked, "preview.png");
    await writeFile(entry, '<img src="preview.png">');
    await writeFile(picture, "published");
    await writeFile(join(linked, "private.js"), "unpublished");
    await writeFile(join(other, "preview.png"), "outside");
    await symlink(join(other, "preview.png"), join(linked, "escaped.png"));
    expect((await readMarkdownImage(picture, project)).body.toString()).toBe("published");
    await expect(readMarkdownImage(join(linked, "escaped.png"), project)).rejects.toThrow();
    await expect(readMarkdownImage(join(other, "preview.png"), project)).rejects.toThrow();
    const proof = { source: { ref: { agent: "codex", id: "native", projectPath: project } }, rowId: 1 };
    const service = new RemoteHtmlPreview(() => [project], async (_source, row, path) => row === 1 && path === entry);
    await expect(service.create([entry, project], "owner")).rejects.toThrow();
    await expect(service.create([entry, project, { ...proof, rowId: 2 }], "owner")).rejects.toThrow();
    const lease = await service.create([entry, project, proof], "owner");
    const page = lease.url.slice(HTML_RESOURCE_PATH.length);
    expect((await service.readDirect(page, "foreign")).ok).toBe(false);
    expect((await service.readDirect(page.replace("index.html", "preview.png"), "owner")).ok).toBe(false);
    expect((await service.readDirect(page, "owner")).status).toBe(200);
    expect((await service.read(page, "GET", "owner", false)).status).toBe(200);
    const asset = page.replace("index.html", "preview.png");
    expect(service.assetSession(asset)).toBe("owner");
    expect(await (await service.readDirect(asset, "owner")).text()).toBe("published");
    expect((await service.readDirect(asset, "foreign")).ok).toBe(false);
    expect((await service.readDirect(page.replace("index.html", "private.js"), "owner")).status).toBe(403);
    expect((await service.read(asset, "GET", "owner", true)).status).toBe(200);
    expect((await service.read(page.replace("index.html", "private.js"), "GET", "owner", false)).status).toBe(403);
    service.release(lease.id, "owner");
    expect(service.assetSession(asset)).toBeUndefined();
    expect((await service.readDirect(asset, "owner")).ok).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("远程预览仍限制单页 2 MiB、单个依赖 10 MiB，直传和网关执行相同检查", async () => {
  const project = await mkdtemp(join(process.cwd(), ".preview-limits-"));
  const service = new RemoteHtmlPreview(() => [project], async () => false);
  try {
    const entry = join(project, "index.html");
    const asset = join(project, "preview.png");
    await writeFile(entry, '<img src="preview.png">');
    await writeFile(asset, "");
    await truncate(asset, 10 * 1024 * 1024 + 1);
    const lease = await service.create([entry, project], "owner");
    const page = lease.url.slice(HTML_RESOURCE_PATH.length);
    // 云端引导页复用 HEAD 的响应头，正文长度与原文件不同。
    const shell = previewShell(await service.read(page, "HEAD", "owner", false));
    expect(shell.status).toBe(200);
    const shellSize = (await shell.arrayBuffer()).byteLength;
    expect([null, String(shellSize)]).toContain(shell.headers.get("content-length"));
    const entryResponse = await service.readDirect(page, "owner");
    expect(await entryResponse.text()).toContain("preview.png");
    await truncate(entry, 2 * 1024 * 1024 + 1);
    await expect(service.create([entry, project], "owner")).rejects.toThrow("2 MiB");
    for (const resource of [page, page.replace("index.html", "preview.png")]) {
      expect((await service.readDirect(resource, "owner")).status).toBe(413);
      expect((await service.read(resource, "GET", "owner", false)).status).toBe(413);
    }
  } finally {
    service.clear();
    await rm(project, { recursive: true, force: true });
  }
});
