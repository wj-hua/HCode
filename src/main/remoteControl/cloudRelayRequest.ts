// 将 GTools 网关的 req_start 转为回环 HTTP 请求参数。隧道负责连接和流的生命周期。
import type { RequestOptions } from "node:http";

const CLOUD_PROOF_HEADER = "x-hcode-cloud-proof";

/** 网关路由可能已解码路径，但查询串沿用原始编码。只转义裸字符，保留 %XX、分隔符和重复参数。 */
function encodeRelayPath(path: unknown): string {
  if (typeof path !== "string" || !path.startsWith("/") || /[\x00-\x1f\x7f]/u.test(path)) {
    throw new TypeError("云中继请求路径无效");
  }
  return path.replace(/[^\x21-\x7e]+|#|%(?![\da-fA-F]{2})/gu, encodeURIComponent);
}

/** 仅允许隧道注入本机凭据，保留网关转发的重复请求头。 */
function relayHeaders(pairs: unknown, proof?: string): Record<string, string | string[]> {
  if (!Array.isArray(pairs)) throw new TypeError("云中继请求头无效");
  const headers: Record<string, string | string[]> = Object.create(null);
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string") {
      throw new TypeError("云中继请求头无效");
    }
    const name = pair[0].toLowerCase();
    if (name === CLOUD_PROOF_HEADER) continue;
    const value = pair[1];
    const existing = headers[name];
    if (existing === undefined) headers[name] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else headers[name] = [existing, value];
  }
  if (proof) headers[CLOUD_PROOF_HEADER] = proof;
  return headers;
}

/** 目标地址固定为本机，非法控制帧交给隧道按流报错。HTTP 方法和头部字符由 Node 校验。 */
export function relayRequestOptions(message: Record<string, unknown>, port: number, proof?: string): RequestOptions {
  if (typeof message.method !== "string" || !message.method) throw new TypeError("云中继请求方法无效");
  return {
    host: "127.0.0.1",
    port,
    method: message.method,
    path: encodeRelayPath(message.path),
    headers: relayHeaders(message.headers, proof),
  };
}
