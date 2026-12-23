// 从实际请求边界检查 HTML、相对资源及文件访问隔离。
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HtmlPreviewService } from "../htmlPreview.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "hcode-html-preview-"));
  directories.push(root);
  const project = join(root, "project");
  await mkdir(join(project, "design"), { recursive: true });
  await writeFile(join(project, "design", "页面.html"), '<!doctype html><button onclick="this.textContent=\'已点击\'">测试</button><script src="../app.js"></script>');
  await writeFile(join(project, "app.js"), 'document.body.dataset.loaded = "true";');
  await writeFile(join(project, ".env"), "PRIVATE_VALUE=secret");
  await writeFile(join(root, "outside.js"), "secret");
  await symlink(join(root, "outside.js"), join(project, "escape.js"));
  return { root, project, path: join(project, "design", "页面.html"), service: new HtmlPreviewService("local") };
}

describe("隔离 HTML 预览", () => {
  it("提供真实页面及相对脚本，并使用独立 CSP 和不可访问宿主的沙箱", async () => {
    const data = await fixture();
    const lease = await data.service.create(data.path, data.project);
    const page = await data.service.respond(new Request(lease.url));
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(await page.text()).toContain('onclick="this.textContent=');
    const csp = page.headers.get("content-security-policy")!;
    expect(csp).toContain("sandbox allow-scripts");
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).toContain("connect-src 'none'");
    const resource = await data.service.respond(new Request(new URL("../app.js", lease.url)));
    expect(resource.status).toBe(200);
    expect(await resource.text()).toContain("dataset.loaded");
  });

  it("拒绝目录穿越、项目外符号链接、私有配置及非读取请求", async () => {
    const data = await fixture();
    const lease = await data.service.create(data.path, data.project);
    const url = new URL(lease.url);
    const origin = `${url.protocol}//${url.host}`;
    for (const target of ["/%2e%2e%2foutside.js", "/escape.js", "/.env"]) {
      const response = await data.service.respond(new Request(`${origin}${target}`));
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(await response.text()).not.toContain("secret");
    }
    expect((await data.service.respond(new Request(lease.url, { method: "POST" }))).status).toBe(405);
  });

  it("超过通用文本上限的本地 HTML 仍能完整加载为页面", async () => {
    const data = await fixture();
    const html = `<!doctype html><button>大文件交互</button><!--${"x".repeat(5 * 1024 * 1024)}--><script>document.body.dataset.ready = 'true';</script>`;
    await writeFile(data.path, html);
    const lease = await data.service.create(data.path, data.project);
    const page = await data.service.respond(new Request(lease.url));
    expect(page.status).toBe(200);
    expect(await page.text()).toBe(html);
    const head = await data.service.respond(new Request(lease.url, { method: "HEAD" }));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  it("刷新或关闭后撤销旧地址，拒绝非 HTML 和超过页面读取上限的文件", async () => {
    const data = await fixture();
    const lease = await data.service.create(data.path, data.project);
    data.service.release(lease.id);
    expect((await data.service.respond(new Request(lease.url))).status).toBe(404);
    await expect(data.service.create(join(data.project, "app.js"), data.project)).rejects.toThrow();
    await truncate(data.path, 100 * 1024 * 1024 + 1);
    await expect(data.service.create(data.path, data.project)).rejects.toThrow(/104857601 字节.*100 MiB/);
  });

  it("本地单个依赖允许 50 MiB，支持分块读取、取消和超限拒绝", async () => {
    const data = await fixture();
    const asset = join(data.project, "app.js");
    const limit = 50 * 1024 * 1024;
    await truncate(asset, limit);
    const lease = await data.service.create(data.path, data.project);
    const url = new URL("../app.js", lease.url);
    const response = await data.service.respond(new Request(url));
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.value!.length).toBeGreaterThan(0);
    expect(first.value!.length).toBeLessThan(limit);
    await reader.cancel();
    await truncate(asset, limit + 1);
    expect((await data.service.respond(new Request(url, { method: "HEAD" }))).status).toBe(413);
  });

  it("跨块中文可读，尾部 UTF-8 残缺、二进制和文件缺失分别提示", async () => {
    const data = await fixture();
    await writeFile(data.path, " ".repeat(65535) + "核对");
    const lease = await data.service.create(data.path, data.project);
    data.service.release(lease.id);
    await writeFile(data.path, Buffer.from([0xe4, 0xb8]));
    await expect(data.service.create(data.path)).rejects.toThrow(/UTF-8/);
    await writeFile(data.path, "a\0b");
    await expect(data.service.create(data.path)).rejects.toThrow(/二进制/);
    await expect(data.service.create(join(data.project, "missing.html"))).rejects.toThrow(/不存在/);
  });

  it("创建预览后文件增长超过上限时，读取明确返回 413", async () => {
    const data = await fixture();
    const lease = await data.service.create(data.path, data.project);
    await truncate(data.path, 100 * 1024 * 1024 + 1);
    const page = await data.service.respond(new Request(lease.url));
    expect(page.status).toBe(413);
  });
});
