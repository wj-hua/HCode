// GWorkLoop 两类任务共用来源名称，各自限定可用能力。临时令牌只在启用成功时返回。
import { GEMINI_MODEL_PREFIX } from "./agyModels.js";
import type { ModelOption } from "./types.js";

export const WORKLOOP_CLI_SOURCES = { codex: "Codex CLI", claude: "Claude Code CLI", agy: "agy / Gemini CLI" } as const;
export type WorkLoopCli = keyof typeof WORKLOOP_CLI_SOURCES;
export const CODING_SOURCES = { ...WORKLOOP_CLI_SOURCES, api: "自定义 API" } as const;
export type WorkLoopCodingSource = keyof typeof CODING_SOURCES;
// agy 即使只初始化一次也会留下会话文件，不能给定时轻量分析使用。
export const INFERENCE_SOURCES = {
  codex: CODING_SOURCES.codex, claude: CODING_SOURCES.claude, api: CODING_SOURCES.api,
} as const;
export type InferenceSource = keyof typeof INFERENCE_SOURCES;

/** 两种任务都必须明确选模型。agy 只使用原生目录提供的 Gemini 基础模型。 */
export function isWorkLoopModel(source: WorkLoopCodingSource, value: string) {
  return value.length > 0 && value.trim() === value && !value.startsWith("-") &&
    (source !== "agy" || value.startsWith(GEMINI_MODEL_PREFIX));
}

/** 轻量模型标识随来源一起出现在 v1 回执中，且作为单个 CLI 参数传递，不能接受选项或默认模型占位。 */
export function isCliAnalysisModel(source: WorkLoopCli, value: string) {
  return Object.hasOwn(INFERENCE_SOURCES, source) && isWorkLoopModel(source, value) &&
    /^[\w./:+@~-]+$/.test(value) && source.length + 1 + value.length <= 180;
}

/** 普通会话可能提供静态别名。定时任务不能据此推断账号支持的档位。 */
export function workLoopEfforts(model?: ModelOption) {
  return model?.presetEfforts ? undefined : model?.efforts;
}

/** 只接受所选模型声明的档位。CLI 值要能作为独立参数传递，API 则保留渠道已校验的自定义标识。 */
export function isWorkLoopEffort(source: WorkLoopCodingSource, efforts: readonly string[] | undefined, effort: string): boolean {
  if (!effort || !efforts?.includes(effort)) return false;
  return source === "api" || /^[a-zA-Z0-9][\w-]*$/.test(effort);
}

export interface InferenceConfig {
  source: InferenceSource;
  /** API 使用渠道与模型组合值，CLI 只使用其模型目录中的明确标识。 */
  selection: string;
  /** 省略时沿用 CLI 或服务默认，不从普通聊天读取偏好。 */
  effort?: string;
}

export interface InferenceStatus extends InferenceConfig {
  revision: string;
  socket: string;
}

export interface InferenceGrant extends InferenceStatus {
  token: string;
}
