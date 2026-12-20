// 只识别当前节点下已签发的媒体地址。外链、本机资源和其他节点仍由原来的加载器处理。
import { REMOTE_MEDIA_PATH } from "@hcode/shared/remoteControl";
import { remoteBridge } from "../bridge";

export function sessionMedia(source: string) {
  if (typeof document === "undefined" || !remoteBridge?.resources) return;
  const prefix = new URL(REMOTE_MEDIA_PATH, document.baseURI);
  const url = URL.parse(source, document.baseURI);
  if (!url || url.origin !== prefix.origin || !url.pathname.startsWith(prefix.pathname)) return;
  const ref = url.pathname.slice(prefix.pathname.length);
  if (!ref || ref.includes("/")) return;
  return { client: remoteBridge.resources, ref, url };
}

/** 仅断线时走现有带登录校验的媒体接口，拒绝访问和校验失败不再换路。 */
export async function fetchSessionMedia(source: string, options: RequestInit & { signal: AbortSignal }) {
  const media = sessionMedia(source);
  if (!media) return fetch(source, options);
  const result = await media.client.asset("media", media.ref, media.url.searchParams.has("thumbnail"), options.signal);
  options.signal.throwIfAborted();
  if (!result) {
    media.url.searchParams.set("bounded", "1");
    return fetch(media.url, options);
  }
  return new Response(result.bytes as Uint8Array<ArrayBuffer>, {
    headers: { "Content-Type": result.type, "Content-Length": String(result.bytes.length) },
  });
}
