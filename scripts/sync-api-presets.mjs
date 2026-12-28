// 维护者手动生成供应商快照。只读取本地 pi-ai 的公开模型 JSON，不运行其代码或读取 Harness 账户。
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const root =
  process.argv[2] ?? "/Applications/DeepSeek Harness.app/Contents/Resources/app/dsh/node_modules/@earendil-works/pi-ai";
const data = join(root, "dist/providers/data");
const info = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
if (info.name !== "@earendil-works/pi-ai" || info.license !== "MIT") throw Error("请核对目录来源与许可");
const protocols = new Map([
  ["openai-completions", "chat"],
  ["openai-responses", "responses"],
  ["anthropic-messages", "anthropic"],
  ["google-generative-ai", "gemini"],
]);
// 这些渠道还依赖用户的部署、账户标识或专用授权，不能作为通用密钥模板。
const accountSpecific = new Set(["azure", "cloudflare-ai-gateway", "cloudflare-workers-ai", "github-copilot"]);
const names = new Map(
  Object.entries({
    deepseek: "DeepSeek",
    openai: "OpenAI",
    anthropic: "Anthropic",
    google: "Google Gemini",
    "minimax-cn": "MiniMax 中国",
    minimax: "MiniMax",
    "kimi-coding": "Kimi Coding",
    moonshotai: "Moonshot AI",
    "moonshotai-cn": "Moonshot AI 中国",
    openrouter: "OpenRouter",
    zai: "Z.AI",
    "zai-coding-cn": "智谱 Coding 中国",
    "qwen-token-plan-cn": "通义千问团队版 中国",
    "qwen-token-plan-individual-cn": "通义千问个人版 中国",
    xiaomi: "小米 MiMo",
    "xiaomi-token-plan-cn": "小米 MiMo Token Plan 中国",
  }),
);

const templates = [];
for (const file of (await readdir(data)).sort()) {
  if (!/^[a-z0-9-]+\.json$/.test(file)) continue;
  const provider = file.slice(0, -5);
  if (accountSpecific.has(provider)) continue;
  const entries = JSON.parse(await readFile(join(data, file), "utf8"));
  for (const [api, protocol] of protocols) {
    if (!entries[api]) continue;
    const items = Object.values(entries[api]);
    const endpoint = new URL(items[0].baseUrl);
    if (
      endpoint.protocol !== "https:" ||
      endpoint.search ||
      endpoint.hash ||
      endpoint.username ||
      endpoint.password ||
      items.some(
        (item) =>
          item.baseUrl !== items[0].baseUrl || item.provider !== provider || item.api !== api || typeof item.id !== "string",
      )
    )
      throw Error("请检查端点和模型 " + file);
    // pi-ai 的 Anthropic 适配器自行拼接 /v1，HCode 的 SDK 要求基础地址已经包含版本。
    const baseURL = endpoint.href.replace(/\/+$/, "") + (protocol === "anthropic" ? "/v1" : "");
    const key = provider === "google" ? "gemini" : provider;
    const additional = templates.some((entry) => entry.id === key);
    const id = additional ? key + "-" + protocol : key;
    const name = (names.get(provider) ?? provider) + (additional ? " · " + protocol : "");
    templates.push({ id, name, protocol, baseURL, models: [...new Set(items.map((item) => item.id))].sort() });
  }
}
const snapshot = { source: info.name, version: info.version, templates };
const target = new URL("../src/renderer/app/settings/apiPresets.generated.json", import.meta.url);
await writeFile(target, JSON.stringify(snapshot, null, 2) + "\n");
console.log(
  templates.length +
    " 个模板，" +
    templates.reduce((total, item) => total + item.models.length, 0) +
    " 个模型条目，发布前请复核端点差异。",
);
