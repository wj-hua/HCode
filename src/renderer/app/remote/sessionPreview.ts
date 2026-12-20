// 收集已授权的 HTML 入口与静态依赖。父窗口只搬运字节，实际页面和对象 URL 均在隔离框架内创建。
import { HTML_PREVIEW_SCHEME, type HtmlPreviewLease } from "@hcode/shared/htmlPreview";
import { mapHtmlAssets, MAX_REFERENCES } from "@hcode/shared/htmlAssetReferences";
import { HTML_RESOURCE_PATH, RESOURCE_LIMIT } from "@hcode/shared/sessionResources";
import { MissingResource, type ResourceClient } from "./sessionClient";

type Asset = { key: string; body: Uint8Array | string; type: string };
type Bundle = { html: string; assets: Asset[] };
const MAX_DEPTH = 16;

/** 沙箱无权使用登录 Cookie，断线后由已登录窗口按同一租约读取，禁止向框架提供通用代理。 */
async function readAsset(client: ResourceClient, ref: string, signal: AbortSignal) {
  const direct = await client.asset("html", ref, false, signal);
  signal.throwIfAborted();
  if (direct) return direct;
  const response = await fetch(HTML_RESOURCE_PATH + ref + "?__hc_asset=1", {
    credentials: "same-origin", mode: "same-origin", redirect: "error", signal,
  });
  if (response.status === 404) throw new MissingResource("页面资源已失效，请刷新预览");
  if (!response.ok) throw new Error("页面资源读取失败（" + response.status + "）");
  const type = response.headers.get("content-type");
  if (!type) throw new Error("缺少页面资源类型");
  return { type, bytes: new Uint8Array(await response.arrayBuffer()) };
}

/** 仅处理同一租约的本地资源。依赖环或超出内存预算时交回原沙箱按需加载。 */
export async function previewBundle(client: ResourceClient, lease: HtmlPreviewLease, signal: AbortSignal): Promise<Bundle | undefined> {
  const prefix = HTML_RESOURCE_PATH + lease.id;
  if (!lease.url.startsWith(prefix + "/")) throw new Error("页面预览地址无效");
  const entry = new URL(HTML_PREVIEW_SCHEME + "://" + lease.id + lease.url.slice(prefix.length));
  const assets: Asset[] = [];
  const keys = new Map<string, string>();
  const visiting = new Set<string>();
  let total = 0;

  async function visit(url: URL): Promise<Asset | undefined> {
    if (visiting.has(url.pathname) || visiting.size >= MAX_DEPTH || keys.size >= MAX_REFERENCES) return;
    const result = await readAsset(client, lease.id + url.pathname, signal);
    signal.throwIfAborted();
    total += result.bytes.length;
    if (total > RESOURCE_LIMIT) return;
    const key = "hc-resource-" + crypto.randomUUID();
    const { type, bytes } = result;
    if (!/^text\/(html|css|javascript)\b/.test(type)) return { key, body: bytes, type };
    visiting.add(url.pathname);
    const text = new TextDecoder().decode(bytes);
    const children = new Map<string, URL>();
    mapHtmlAssets(text, url, child => {
      if (children.size <= MAX_REFERENCES) children.set(child.pathname, child);
    });
    if (children.size > MAX_REFERENCES) return;
    for (const [path, child] of children) {
      if (keys.has(path)) continue;
      let asset: Asset | undefined;
      try {
        asset = await visit(child);
      } catch (error) {
        // 与浏览器的逐资源 404 一致。缺图仍可读页面，绝不因缺失而改走另一个读取入口。
        if (!(error instanceof MissingResource)) throw error;
        keys.set(path, "about:invalid");
        continue;
      }
      if (!asset) return;
      keys.set(path, asset.key);
      assets.push(asset);
    }
    visiting.delete(url.pathname);
    return { key, body: mapHtmlAssets(text, url, child => keys.get(child.pathname)), type };
  }

  const page = await visit(entry);
  if (page && typeof page.body === "string" && page.type.startsWith("text/html")) return { html: page.body, assets };
}

/** 临时端口只允许指定框架接收一次内容，不向项目脚本暴露读取接口。 */
export function deliverPreview(frame: HTMLIFrameElement, url: URL, bundle: Bundle, signal: AbortSignal, onTimeout: () => void) {
  const nonce = crypto.randomUUID();
  url.searchParams.set("__hc_frame", nonce);
  const timer = setTimeout(() => {
    window.removeEventListener("message", receive);
    onTimeout();
  }, 15_000);
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  const receive = (event: MessageEvent) => {
    if (event.source !== frame.contentWindow || event.origin !== "null" || event.data?.frame !== nonce || !event.ports[0]) return;
    window.removeEventListener("message", receive);
    clearTimeout(timer);
    const port = event.ports[0];
    port.postMessage(bundle);
    port.close();
  };
  window.addEventListener("message", receive, { signal });
  frame.src = url.href;
}
