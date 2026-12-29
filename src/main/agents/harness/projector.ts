// 只映射可展示的会话事件。宿主提示、模型请求头和原始重放元数据不进入时间线。
import { z } from "zod";
import { ChatProjector } from "../chatProjector.js";
import { imageAttachment, isRecord, MAX_LOCAL_IMAGE_BYTES, type UserAttachment } from "../rowProjectorBase.js";
import type { ChatUsage } from "../../../shared/types.js";
import type { TurnResult } from "../../../shared/collaboration.js";

const stepNumber = z.number().int().positive();
const progressFrame = z.union([
  z.object({ phase: z.enum(["waiting", "thinking", "preparingTool"]) }),
  z.object({ outputTokens: z.number().int().nonnegative() }),
]);
const eventSchema = z.object({ type: z.string(), time: z.number(), data: z.record(z.string(), z.unknown()) });
const textOf = (content: unknown) =>
  Array.isArray(content)
    ? content
        .filter(isRecord)
        .map((block) => (block.type === "text" && typeof block.text === "string" ? block.text : ""))
        .join("")
    : "";

const imageBlock = z.object({
  mediaType: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]),
  data: z.base64().min(1).max(Math.ceil(MAX_LOCAL_IMAGE_BYTES / 3) * 4),
  name: z.string().optional(),
});

/** 同一条消息可以包含多张图。坏图只标记该附件，不把地址或非图片数据交给渲染层。 */
function userInput(content: unknown) {
  const attachments: UserAttachment[] = [];
  let missing = 0;
  for (const block of Array.isArray(content) ? content : []) {
    if (!isRecord(block) || block.type !== "image") continue;
    const image = imageBlock.safeParse(block);
    if (!image.success || Buffer.byteLength(image.data.data, "base64") > MAX_LOCAL_IMAGE_BYTES) {
      missing++;
      continue;
    }
    const { mediaType, data, name } = image.data;
    attachments.push(imageAttachment(mediaType, data, name));
  }
  const body = textOf(content);
  const text = missing ? [`[${missing} 张图片无法加载]`, body].filter(Boolean).join("\n") : body;
  return { text, attachments };
}

/** Harness 实时与回放都可能传入序列化参数。坏帧只影响本条摘要，不回显未解析内容。 */
function toolInput(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return isRecord(value) ? value : { description: "工具参数无法解析" };
}

export class HarnessProjector extends ChatProjector {
  usage?: ChatUsage;
  outcome?: TurnResult;
  requestId?: string;
  private userSeen = false;
  private step?: number;
  private committedTokens?: number;

  /** 当前请求的流式用量是快照，仅在收到正式消息后计入累计值，避免重复相加。 */
  progress(frame: unknown) {
    const update = progressFrame.parse(frame);
    if ("phase" in update) this.updateProgress(update);
    else this.updateProgress({ outputTokens: (this.committedTokens ?? 0) + update.outputTokens });
  }

  private recordUsage(usage: unknown) {
    if (!isRecord(usage)) return;
    const { inputTokens, outputTokens } = usage;
    if (typeof inputTokens !== "number" || typeof outputTokens !== "number") return;
    if (!Number.isSafeInteger(outputTokens) || outputTokens < 0) return;
    this.usage = { inputTokens, outputTokens };
    this.committedTokens = (this.committedTokens ?? 0) + outputTokens;
    this.updateProgress({ outputTokens: this.committedTokens });
  }

  /** 同一入口处理分页回放和后续流。只把显式用户来源当成输入。 */
  consume(input: unknown) {
    const { type, time, data } = eventSchema.parse(input);
    const message = isRecord(data.message) ? data.message : undefined;
    switch (type) {
      case "turn/start":
        this.lastAnswer = "";
        this.userSeen = false;
        this.requestId = undefined;
        this.usage = undefined;
        this.outcome = undefined;
        this.step = undefined;
        this.committedTokens = undefined;
        break;
      case "step/start":
        this.step = stepNumber.parse(data.step);
        this.updateProgress({ phase: "waiting", step: this.step });
        break;
      case "user/message": {
        if (!isRecord(data.source) || data.source.kind !== "user") break;
        const { text, attachments } = userInput(data.content);
        if (this.userSeen) this.appendGuidedInput(text, time, undefined, attachments);
        else {
          this.requestId = typeof data.source.rpcId === "string" ? data.source.rpcId : undefined;
          this.beginUserTurn(text, time, undefined, attachments);
          // 原生 step/start 可早于首条用户消息。
          this.updateProgress({ phase: "waiting", step: this.step });
          this.userSeen = true;
        }
        break;
      }
      case "assistant/message":
        this.answer(textOf(message?.content), time);
        this.recordUsage(data.usage);
        break;
      case "assistant/attempt":
        this.answer(textOf(message?.content), time);
        this.updateProgress({ phase: "waiting", outputTokens: this.committedTokens });
        break;
      case "tool/call":
        if (typeof data.callId === "string" && typeof data.name === "string") {
          this.tool(data.callId, data.name, toolInput(data.arguments), time);
        }
        break;
      case "tool/result":
        if (typeof message?.toolCallId === "string")
          this.result(message.toolCallId, textOf(message.content), message.isError === true, time);
        break;
      case "turn/end": {
        const kind = isRecord(data.reason) ? data.reason.kind : undefined;
        if (kind === "completed") {
          this.outcome = "succeeded";
          this.closeTurn(time);
        } else if (kind === "cancelled" || kind === "aborted" || kind === "interrupted") {
          this.outcome = "cancelled";
          this.closeTurn(time, "completedInterrupted");
        } else {
          this.outcome = "failed";
          this.failTurn("Harness 回合未完成，请在桌面端查看详情", time);
        }
      }
    }
  }
}
