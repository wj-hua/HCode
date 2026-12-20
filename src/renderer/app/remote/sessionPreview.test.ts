// HTML 依赖必须沿用签发页面的租约。模拟传输边界，核对直连与断线后的同源回退。
import { afterEach, expect, it, vi } from "vitest";
import { HTML_RESOURCE_PATH } from "@hcode/shared/sessionResources";
import { ResourceClient } from "./sessionClient";
import { previewBundle } from "./sessionPreview";

const lease = { id: "lease", url: HTML_RESOURCE_PATH + "lease/index.html" };
const controller = new AbortController();
const client = new ResourceClient(vi.fn(), controller.signal);
const html = '<img src="missing.png"><link href="css/app.css"><img src="https://example.org/external.png">';
const input = { bytes: new TextEncoder().encode(html), type: "text/html" };

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("主页面直连，断线后由父页面逐项带登录读取，缺图仍能加载嵌套样式", async () => {
  const asset = vi.spyOn(client, "asset").mockResolvedValueOnce(input).mockResolvedValue(undefined);
  const request = vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response('p {background:url("../picture.png")}', { headers: { "Content-Type": "text/css" } }))
    .mockResolvedValueOnce(new Response(new Uint8Array([1, 2]), { headers: { "Content-Type": "image/png" } }));
  vi.stubGlobal("fetch", request);
  const result = await previewBundle(client, lease, controller.signal);
  expect(asset).toHaveBeenCalledTimes(4);
  expect(request.mock.calls.map(([path]) => path)).toEqual(["missing.png", "css/app.css", "picture.png"]
    .map(path => HTML_RESOURCE_PATH + "lease/" + path + "?__hc_asset=1"));
  for (const [, options] of request.mock.calls) expect(options).toMatchObject({ credentials: "same-origin", mode: "same-origin", redirect: "error" });
  expect(result?.html).toContain("https://example.org/external.png");
  expect(result?.html).toContain("about:invalid");
  expect(result?.assets).toHaveLength(2);
  expect(result?.assets[1]?.body).toContain(result!.assets[0]!.key);
  expect(result?.html).toContain(result!.assets[1]!.key);
});

it("资源被拒绝时不改走中继，也不读取其他租约", async () => {
  const asset = vi.spyOn(client, "asset").mockResolvedValueOnce(input).mockRejectedValue(new Error("访问被拒绝"));
  const request = vi.fn();
  vi.stubGlobal("fetch", request);
  await expect(previewBundle(client, { ...lease, id: "other" }, controller.signal)).rejects.toThrow("地址无效");
  expect(asset).not.toHaveBeenCalled();
  await expect(previewBundle(client, lease, controller.signal)).rejects.toThrow("访问被拒绝");
  expect(request).not.toHaveBeenCalled();
});
