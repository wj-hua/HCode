// 自定义模型渠道的桌面设置契约。密钥只能写入，不随模型列表或远程配置回传。
export const API_PROTOCOLS = {
  chat: "OpenAI Chat Completions",
  responses: "OpenAI Responses",
  anthropic: "Anthropic Messages",
  gemini: "Gemini API",
} as const;
/** 可选覆盖项以模型原始 ID 关联，允许保留旧版渠道的统一默认参数。 */
export interface ApiModel {
  id: string;
  name?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  efforts?: string[];
}

export interface ApiChannel {
  id: string;
  name: string;
  protocol: keyof typeof API_PROTOCOLS;
  baseURL: string;
  models: string[];
  options?: ApiModel[];
  efforts: string[];
  contextWindow?: number;
}
/** 模型选择器和请求端必须使用相同的档位与容量，空档位数组表示显式关闭。 */
export function modelConfig(channel: ApiChannel, id: string) {
  const option = channel.options?.find((item) => item.id === id);
  return {
    id,
    name: option?.name ?? id,
    efforts: option?.efforts ?? channel.efforts,
    contextWindow: option?.contextWindow ?? channel.contextWindow,
    maxOutputTokens: option?.maxOutputTokens,
  };
}

export type ChannelDraft = ApiChannel & { apiKey?: string };

const RECENT_API_LIMIT = 3;

/** 旧设置只有上次选择。按完整渠道/模型值去重，模型 ID 中可能还含有斜线。 */
export function recentApiSelections(previous: unknown, selected?: string): string[] {
  const result = new Set<string>();
  for (const value of [selected, ...(Array.isArray(previous) ? previous : [])]) {
    if (typeof value !== "string" || value.indexOf("/") < 1 || value.endsWith("/")) continue;
    result.add(value);
    if (result.size === RECENT_API_LIMIT) break;
  }
  return [...result];
}
