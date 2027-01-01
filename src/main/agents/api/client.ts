// 由 AI SDK 处理四种协议的流式帧。禁止跨地址重定向和自动重试，错误中不携带请求头或响应正文。
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { streamText, isLoopFinished, type ToolSet, type ModelMessage, type LanguageModelUsage } from "ai";
import { z } from "zod";
import type { ChatProgress } from "../chatProjector.js";
import { ModelIdleTimeout } from "./modelIdleTimeout.js";
import { isRecord } from "../rowProjectorBase.js";
import { modelConfig, type ApiChannel } from "../../../shared/apiChannels.js";
import type { ChatUsage } from "../../../shared/types.js";
type Route = ApiChannel & { apiKey: string };

/** 只有本模块生成的固定错误提示可以发回渲染端。 */
export class ApiRequestError extends Error {}
export class ApiStreamError extends ApiRequestError {}

/** 按状态码提示可操作的检查项，避免服务端正文泄露密钥。 */
function discoveryFailure(status: number) {
  const prefix = "获取模型失败（HTTP " + status + "）";
  if (status === 401) return prefix + "，请检查 API Key 是否正确或已过期";
  if (status === 403) return prefix + "，请检查 API Key 的访问权限和服务端限制";
  if (status === 404) return prefix + "，请检查基础 URL 是否包含版本路径（如 /v1），或手动填写模型 ID";
  return prefix + "，可手动填写模型 ID";
}

export async function discover(channel: Route) {
  const { protocol, apiKey, baseURL } = channel;
  const headers = new Headers();
  if (protocol === "anthropic") {
    headers.set("x-api-key", apiKey);
    headers.set("anthropic-version", "2023-06-01");
  } else if (protocol === "gemini") headers.set("x-goog-api-key", apiKey);
  else headers.set("Authorization", "Bearer " + apiKey);
  const response = await fetch(baseURL + "/models", { headers, redirect: "error", signal: AbortSignal.timeout(12000) }).catch(
    () => {
      throw Error("无法连接模型目录，请检查基础 URL 的协议、主机、端口和网络连接");
    },
  );
  if (!response.ok) throw Error(discoveryFailure(response.status));
  const body: unknown = await response.json().catch(() => null);
  const result =
    protocol === "gemini"
      ? z.object({ models: z.array(z.object({ name: z.string() })) }).safeParse(body)
      : z.object({ data: z.array(z.object({ id: z.string() })) }).safeParse(body);
  if (!result.success) throw Error("模型目录格式不符合所选协议");
  const ids =
    "models" in result.data
      ? result.data.models.map((item) => item.name.replace(/^models\//, ""))
      : result.data.data.map((item) => item.id);
  if (!ids.length) throw Error("该渠道未返回可用模型");
  return [...new Set(ids)];
}

export interface ApiTurn {
  system?: string;
  channel: Route;
  model: string;
  effort?: string;
  messages: ModelMessage[];
  tools?: ToolSet;
  /** 一次性分类请求只能收紧渠道的输出上限，普通对话沿用渠道配置。 */
  stateless?: { maxOutputTokens: number };
  signal: AbortSignal;
  onText: (text: string) => void;
  onProgress: (change: ChatProgress) => void;
}

/** 部分 Chat 兼容渠道通过扩展字段表示推理。仅判断首个候选是否有信号，原文不离开协议层。 */
function chatThinking(frame: Record<string, unknown>) {
  const first = Array.isArray(frame.choices) ? frame.choices[0] : undefined;
  if (!isRecord(first) || !isRecord(first.delta)) return false;
  const signal = first.delta.reasoning_content;
  return typeof signal === "string" && signal.length > 0;
}

/** Chat 使用流式快照。Gemini 只有输入计数时 SDK 会补零，须先确认确有输出或思考用量。 */
function stepOutputTokens(protocol: ApiChannel["protocol"], usage: LanguageModelUsage) {
  if (protocol === "chat") return;
  if (protocol === "gemini") {
    const raw = usage.raw;
    if (!isRecord(raw) || (raw.candidatesTokenCount == null && raw.thoughtsTokenCount == null)) return;
  }
  return usage.outputTokens;
}

/** 各步用量为独立快照。多次上报覆盖当前步，只有步骤结束才计入已完成用量。 */
function outputUsage(onProgress: ApiTurn["onProgress"]) {
  let completed: number | undefined;
  let current: number | undefined;
  function report(tokens: unknown) {
    if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens < 0 || tokens === current) return;
    const outputTokens = (completed ?? 0) + tokens;
    if (!Number.isSafeInteger(outputTokens)) return;
    current = tokens;
    onProgress({ outputTokens });
  }
  return {
    report,
    finishStep(tokens: unknown) {
      report(tokens);
      if (current !== undefined) completed = (completed ?? 0) + current;
      current = undefined;
    },
    get total() {
      return completed;
    },
  };
}

/** 超时只中止模型流，保留上层会话的取消信号用于识别用户主动停止。 */
export async function complete(turn: ApiTurn): Promise<ChatUsage> {
  const idle = new ModelIdleTimeout();
  try {
    return await streamReply(turn, idle);
  } catch (error) {
    if (idle.signal.aborted) throw new ApiRequestError(idle.message);
    throw error;
  } finally {
    idle.close();
  }
}

/** 中转站的自定义模型 ID 也应能传递其声明的推理档位。 */
async function streamReply(turn: ApiTurn, idle: ModelIdleTimeout): Promise<ChatUsage> {
  const { channel, model, effort, messages, signal, tools, onText, onProgress } = turn;
  const { apiKey, baseURL, protocol } = channel;
  let status: number | undefined;
  const transport: typeof fetch = async (url, init) => {
    let body = init?.body;
    if (effort && typeof body === "string") {
      const request = JSON.parse(body);
      if (protocol === "chat") request.reasoning_effort = effort;
      if (protocol === "responses") request.reasoning = { ...request.reasoning, effort };
      if (protocol === "anthropic") request.output_config = { effort };
      if (protocol === "gemini")
        request.generationConfig = { ...request.generationConfig, thinkingConfig: { thinkingLevel: effort.toUpperCase() } };
      body = JSON.stringify(request);
    }
    const response = await fetch(url, { ...init, body, redirect: "error" });
    status = response.status;
    return idle.observe(response);
  };
  const config = { apiKey, baseURL, fetch: transport };
  const models = {
    anthropic: () => createAnthropic(config)(model),
    gemini: () => createGoogleGenerativeAI(config)(model),
    responses: () => createOpenAI(config).responses(model),
    chat: () => createOpenAI(config).chat(model),
  };
  const { contextWindow, maxOutputTokens } = modelConfig(channel, model);
  const usage = outputUsage(onProgress);
  let contextUsedTokens: number | undefined;
  const result = streamText({
    system: turn.system,
    // start-step 随首个响应分片到达。请求发出前就更新步数，覆盖首字等待期。
    experimental_onStepStart: ({ stepNumber }) => {
      idle.pulse();
      onProgress({ phase: "waiting", step: stepNumber + 1 });
    },
    experimental_onToolCallStart: () => idle.toolStarted(),
    experimental_onToolCallFinish: () => idle.toolFinished(),
    includeRawChunks: protocol === "chat",
    maxOutputTokens: turn.stateless ? Math.min(turn.stateless.maxOutputTokens, maxOutputTokens ?? Infinity) : maxOutputTokens,
    // 无会话请求显式关闭 OpenAI 协议的响应存储，其他协议不注入扩展参数。
    providerOptions: turn.stateless && (protocol === "chat" || protocol === "responses")
      ? { openai: { store: false } } : undefined,
    model: models[protocol](),
    messages,
    // SDK 默认只跑一步。授权工具后，等工具结果齐全才续跑，直到模型结束、用户停止或模型流空闲超时。
    ...(tools ? { tools, stopWhen: isLoopFinished() } : {}),
    abortSignal: AbortSignal.any([signal, idle.signal]),
    maxRetries: 0,
    onError: () => {
      /* 经 fullStream 的 error 帧统一脱敏 */
    },
  });
  for await (const part of result.fullStream) {
    if (part.type === "tool-error") throw new ApiRequestError("工具调用失败，请检查参数和当前权限");
    if (part.type === "error")
      throw new ApiRequestError(
        status && status >= 400 ? "渠道请求失败（HTTP " + status + "）" : "API 流异常，请检查地址、协议与模型",
      );
    if (part.type === "abort") throw new ApiRequestError("请求中止或超时");
    if (part.type === "raw" && isRecord(part.rawValue)) {
      if (chatThinking(part.rawValue)) onProgress({ phase: "thinking" });
      if (isRecord(part.rawValue.usage)) usage.report(part.rawValue.usage.completion_tokens);
    }
    if (part.type === "reasoning-start") onProgress({ phase: "thinking" });
    if (part.type === "tool-input-start") onProgress({ phase: "preparingTool" });
    if (part.type === "text-delta") onText(part.text);
    if (part.type === "finish-step") {
      // 同一段历史会被反复发送，累计输入只用于用量统计，不能作为当前窗口占用。
      contextUsedTokens = part.usage.inputTokens;
      usage.finishStep(stepOutputTokens(protocol, part.usage));
    }
    if (part.type === "finish") {
      if (part.finishReason !== "stop") throw new ApiStreamError("模型未正常完成（" + part.finishReason + "）");
      const { inputTokens } = part.totalUsage;
      return { inputTokens, outputTokens: usage.total, contextUsedTokens, contextWindowTokens: contextWindow };
    }
  }
  throw new ApiStreamError("API 连接中断，未收到结束事件");
}
