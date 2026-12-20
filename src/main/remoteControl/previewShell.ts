// 云节点只返回固定引导页。项目内容在不具备同源权限的预览框中加载，主窗口不解析或执行项目 HTML。
import { previewPolicy } from "../htmlPreview.js";

const SHELL = `<!doctype html><meta charset="utf-8"><script>
(() => {
  const url = new URL(location.href);
  const pair = new MessageChannel();
  const objects = new Map();
  const resolve = text => text.replace(/hc-resource-[0-9a-f-]{36}/g, key => objects.get(key) ?? key);
  pair.port1.onmessage = event => {
    pair.port1.close();
    for (const {key, body, type} of event.data.assets) {
      const content = typeof body === "string" ? resolve(body) : body;
      objects.set(key, URL.createObjectURL(new Blob([content], {type})));
    }
    const html = resolve(event.data.html);
    document.open();
    document.write(html);
    document.close();
  };
  parent.postMessage({frame: url.searchParams.get("__hc_frame")}, url.origin, [pair.port2]);
})();
</script>`;

/** 沿用原租约的响应头，限制脚本、表单、网络和嵌套框架，禁止注入请求参数。 */
export function previewShell(page: Response) {
  if (!page.headers.get("Content-Type")?.startsWith("text/html")) return new Response(null, { status: 403 });
  const headers = new Headers(page.headers);
  headers.set("Content-Security-Policy", previewPolicy(true));
  return new Response(SHELL, { headers });
}
