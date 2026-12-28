// 本地渠道仓库。整个目录清单用系统密钥加密，磁盘和 IPC 分开校验。
import { z } from "zod";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { ApiChannel, ChannelDraft } from "../../../shared/apiChannels.js";
import { API_PROTOCOLS } from "../../../shared/apiChannels.js";

const identifier = z
  .string()
  .trim()
  .min(1)
  .max(180)
  .regex(/^[\w./:+@~-]+$/);
const capacity = z.number().int().positive().max(100_000_000);
const efforts = z.array(identifier).max(20);
const option = z
  .object({
    id: identifier,
    name: z.string().trim().min(1).max(180).optional(),
    contextWindow: capacity.optional(),
    maxOutputTokens: capacity.optional(),
    efforts: efforts.optional(),
  })
  .strict();
const channelSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,48}$/),
    name: z.string().trim().min(1).max(80),
    protocol: z.enum(Object.keys(API_PROTOCOLS) as (keyof typeof API_PROTOCOLS)[]),
    baseURL: z
      .url()
      .refine((value) => {
        const url = URL.parse(value);
        if (!url) return false;
        const local = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
        return (
          (url.protocol === "https:" || (local && url.protocol === "http:")) &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash
        );
      })
      .transform((value) => new URL(value).href.replace(/\/+$/, "")),
    models: z
      .array(identifier)
      .max(1000)
      .refine((items) => new Set(items).size === items.length),
    efforts,
    options: z.array(option).max(1000).optional(),
    contextWindow: capacity.optional(),
    apiKey: z.string().trim().min(1).max(8192).optional(),
  })
  .strict();
function validModels(channel: ApiChannel) {
  const ids = new Set(channel.models);
  const options = channel.options ?? [];
  return options.every((item) => ids.has(item.id)) && new Set(options.map((item) => item.id)).size === options.length;
}
const savedSchema = channelSchema.required({ apiKey: true }).refine(validModels);

/** 渠道 ID 绑定协议与地址，防止旧会话历史和已存凭据被意外转交到另一个网关。 */
export function parseChannel(input: ChannelDraft, previous?: ApiChannel, discovery = false) {
  const parsed = channelSchema.safeParse(input);
  if (!parsed.success || !validModels(parsed.data)) throw new Error("请检查渠道 ID、HTTPS 地址、模型列表和窗口大小，模型不能重复");
  const value = parsed.data;
  if (value.apiKey && !/^[\x21-\x7e]+$/.test(value.apiKey)) throw new Error("API Key 含有空格或无效字符");
  if (!discovery && !value.models.length) throw new Error("请至少填写一个模型");
  if (previous && (previous.baseURL !== value.baseURL || previous.protocol !== value.protocol)) {
    throw new Error("已有渠道不允许改地址或协议，请使用新的渠道 ID");
  }
  return value;
}

/** 模型名可以含斜线，按第一处分离稳定渠道 ID。 */
export function resolveChannel<T extends ApiChannel>(channels: T[], selection: string) {
  const split = selection.indexOf("/");
  const channel = channels.find((item) => item.id === selection.slice(0, split));
  const model = selection.slice(split + 1);
  if (split < 1 || !channel?.models.includes(model)) throw new Error("请在自定义 API 中选择可用渠道和模型");
  return { channel, model };
}

type Encryption = Pick<typeof import("electron").safeStorage, "encryptString" | "decryptString" | "isEncryptionAvailable">;
export class ChannelStore {
  constructor(
    private file: string,
    private crypto: Encryption,
  ) {}

  private read() {
    if (!existsSync(this.file)) return [];
    const raw = this.crypto.decryptString(readFileSync(this.file));
    const parsed = z.array(savedSchema).safeParse(JSON.parse(raw));
    if (!parsed.success) throw new Error("渠道配置损坏，请检查本机加密存储");
    return parsed.data;
  }

  list(): ApiChannel[] {
    return this.read().map(({ apiKey: _private, ...channel }) => channel);
  }

  resolve(selection: string) {
    return resolveChannel(this.read(), selection);
  }

  /** 只有显式保存才写入本地加密文件。探测模型不修改配置。 */
  prepare(input: ChannelDraft, discovery = false) {
    const previous = this.read().find((item) => item.id === input.id);
    const channel = parseChannel(input, previous, discovery);
    const apiKey = channel.apiKey ?? previous?.apiKey;
    if (!apiKey) throw new Error("请输入 API Key");
    return { ...channel, apiKey };
  }

  save(input: ChannelDraft) {
    const channel = this.prepare(input);
    if (!this.crypto.isEncryptionAvailable()) throw new Error("系统加密服务不可用，未保存");
    const saved = this.read();
    const index = saved.findIndex((entry) => entry.id === channel.id);
    if (index < 0) saved.push(channel);
    else saved[index] = channel;
    const encrypted = this.crypto.encryptString(JSON.stringify(saved));
    writeFileSync(this.file + ".tmp", encrypted, { mode: 0o600 });
    renameSync(this.file + ".tmp", this.file);
    return this.list();
  }
}
