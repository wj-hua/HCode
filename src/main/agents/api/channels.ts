// 本地渠道仓库。整个目录清单用系统密钥加密，磁盘和 IPC 分开校验。
import { z } from "zod";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { ApiChannel, ChannelDraft } from "../../../shared/apiChannels.js";
import { API_PROTOCOLS, providerEndpoint } from "../../../shared/apiChannels.js";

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
    baseURL: z.string().transform((input, context) => {
      const endpoint = providerEndpoint(input);
      if (endpoint.href !== undefined) return endpoint;
      context.addIssue({ code: "custom", message: endpoint.error });
      return z.NEVER;
    }),
    models: z
      .array(identifier)
      .max(1000)
      .refine((items) => new Set(items).size === items.length, "模型 ID 不能重复"),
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
const draftSchema = channelSchema.extend({ confirmedHttpURL: z.string().optional() });
const savedSchema = channelSchema.required({ apiKey: true })
  .transform((channel) => ({ ...channel, baseURL: channel.baseURL.href }))
  .refine(validModels);

/** 按首个错误定位字段，只返回固定文案，不把原始输入或系统校验详情带回页面。 */
function channelIssue(issue: z.core.$ZodIssue) {
  const [field, index, option] = issue.path;
  if (field === "baseURL") return issue.code === "custom" ? issue.message : "请填写基础 URL";
  if (field === "id") return "提供商 ID 需为 1–49 位，以小写字母或数字开头，仅可包含小写字母、数字、下划线和连字符";
  if (field === "name") return "提供商名称需为 1–80 个字符";
  if (field === "protocol") return "请选择支持的 API 协议";
  if (field === "apiKey") return "API Key 不能为空或超过 8192 个字符";
  if (field === "models" && issue.code === "custom") return issue.message;
  const prefix = typeof index === "number" && field !== "efforts" ? "第 " + (index + 1) + " 个模型的" : "";
  const target = field === "options" ? option : field;
  if (target === "contextWindow") return prefix + "上下文窗口需为 1–100000000 的整数";
  if (target === "maxOutputTokens") return prefix + "最大输出需为 1–100000000 的整数";
  if (target === "efforts") return prefix + "思考强度最多 20 档，请检查档位名称";
  if (target === "name") return prefix + "显示名称需为 1–180 个字符";
  if (prefix && (target === "models" || target === "id")) return prefix + " ID 需为 1–180 个字符，不能包含空格或不支持的符号";
  if (field === "models" || field === "options") return "请检查模型列表，最多可添加 1000 个模型";
  return "提供商配置格式无效，请重新填写";
}

/** 渠道 ID 绑定协议与地址，防止旧会话历史和已存凭据被意外转交到另一个网关。 */
export function parseChannel(input: ChannelDraft, previous?: ApiChannel, discovery = false) {
  const parsed = draftSchema.safeParse(input);
  if (!parsed.success) throw new Error(channelIssue(parsed.error.issues[0]!));
  const { confirmedHttpURL, baseURL: endpoint, ...fields } = parsed.data;
  const value = { ...fields, baseURL: endpoint.href };
  if (!validModels(value)) throw new Error("模型选项必须对应列表中的模型，且不能重复");
  if (value.apiKey && !/^[\x21-\x7e]+$/.test(value.apiKey)) throw new Error("API Key 含有空格或无效字符");
  if (!discovery && !value.models.length) throw new Error("请至少填写一个模型");
  if (previous && (previous.baseURL !== value.baseURL || previous.protocol !== value.protocol)) {
    throw new Error("已有渠道不允许改地址或协议，请使用新的渠道 ID");
  }
  // 已保存的地址和协议不可变，沿用之前的确认；新渠道在获取模型或写入前都要核对地址。
  if (!previous && endpoint.requiresConfirmation && confirmedHttpURL !== value.baseURL) {
    throw new Error("请先确认 HTTP 明文传输风险");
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
