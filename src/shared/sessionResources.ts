// 云会话资源通道仅允许有限的只读操作和视觉图片暂存。命令、审批、状态和真正的消息提交仍经已登录网关。
import { receiveBlocks, sendBlocks, type DirectPipe } from "./directTransfer.js";

export const RESOURCE_READS = new Set(["fs:readText", "fs:readMedia", "preview:textPage", "tools:detail"]);
export const RESOURCE_LIMIT = 30 * 1024 ** 2;
export const HTML_RESOURCE_PATH = "api/html-preview/";
export type ResourceReply = { bytes: Uint8Array; type: string };

export function sendBytes(pipe: DirectPipe, bytes: Uint8Array, onProgress?: (sent: number) => void) {
  return sendBlocks(pipe, bytes.length, 0, async (start, length) => new Uint8Array(bytes.subarray(start, start + length)), onProgress ?? (() => {}));
}

/** 只用于受上限约束的内存预览和旧的视觉输入，原始大附件继续分块落盘。 */
export async function readBytes(pipe: DirectPipe, size: unknown) {
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > RESOURCE_LIMIT) throw new Error("会话资源长度无效");
  const bytes = new Uint8Array(size);
  await receiveBlocks(pipe, size, 0, async (offset, data) => { bytes.set(data, offset); });
  return bytes;
}
