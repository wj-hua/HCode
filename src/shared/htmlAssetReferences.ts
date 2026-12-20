// 沙箱页不携带主登录 Cookie。仅允许它读取已交付的 HTML、样式和脚本实际引用的静态资源。
const RESOURCE_EXTENSION = /\.(?:css|m?js|png|jpe?g|gif|webp|svg|ico|avif|woff2?|[ot]tf)$/i;
const RELATIVE_RESOURCE = /(?:\b(?:src|href)\s*=\s*["']([^"']+)["']|url\(\s*["']?([^)'"]+)["']?\s*\)|(?:@import\s+|\bfrom\s+|\bimport\s*\(?\s*)["']([^"']+)["'])/gi;
export const MAX_REFERENCES = 2048;

/** 引用按资源自身的位置解析；只记录本预览地址内的静态文件，不生成目录级通行证。 */
export function collectHtmlAssets(text: string, base: URL, allowed: Set<string>) {
  mapHtmlAssets(text, base, url => { if (allowed.size < MAX_REFERENCES) allowed.add(url.pathname); });
}

/** 两端共用静态引用解析。忽略外域、内嵌数据和非静态文件，不解析或执行项目脚本。 */
export function mapHtmlAssets(text: string, base: URL, replace: (url: URL) => string | void) {
  return text.replace(RELATIVE_RESOURCE, (match, attribute, css, script) => {
    const reference = attribute ?? css ?? script;
    const url = URL.parse(reference, base);
    if (url?.protocol !== base.protocol || url.host !== base.host || !RESOURCE_EXTENSION.test(url.pathname)) return match;
    const value = replace(url);
    if (!value) return match;
    const start = match.lastIndexOf(reference);
    return match.slice(0, start) + value + url.hash + match.slice(start + reference.length);
  });
}
