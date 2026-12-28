// 自定义 API 与 Harness 共用回合进度和 ZCode 行的流式写入，完整消息到达后原位替换增量。
import type { AssistantTextRow, ToolCallRow, TurnHeaderRow } from "@zcode/shared/zcode-protocol-v4";
import { RowProjectorBase, truncate } from "./rowProjectorBase.js";

export type ChatProgress = NonNullable<TurnHeaderRow["chatProgress"]>;

export class ChatProjector extends RowProjectorBase {
  private partial?: number;
  lastAnswer = "";

  /** 复用回合头，桌面、远程和重新打开的视图均通过同一份行快照恢复。 */
  updateProgress(change: ChatProgress) {
    if (!this.turn) return;
    const current = this.rows.get(this.turn.headerRowId);
    if (current?.kind !== "turnHeader") return;
    const previous = current.chatProgress;
    const next = { ...previous, ...change };
    if (previous?.phase === next.phase && previous?.step === next.step && previous?.outputTokens === next.outputTokens) return;
    this.put({ ...current, chatProgress: next });
  }

  /** 结束或中断时清除临时阶段，保留本轮用量与步骤。 */
  override closeTurn(...args: Parameters<RowProjectorBase["closeTurn"]>) {
    this.updateProgress({ phase: undefined });
    super.closeTurn(...args);
  }

  delta(text: string) {
    if (!text) return;
    const at = Date.now();
    this.ensureTurn(at);
    this.updateProgress({ phase: "responding" });
    if (this.partial !== undefined) return this.append(this.partial, "text", text);
    const row = { ...this.base(at), kind: "assistantText", text, state: "streaming" } as const;
    this.partial = row.rowId;
    this.put(row);
  }

  /** API 工具调用会分隔两段增量回复，结束前一段，避免后面的文字出现在工具之前。 */
  finishPartial() {
    if (this.partial === undefined) return;
    this.patch<AssistantTextRow>(this.partial, (row) => ({ ...row, state: "complete" }));
    this.partial = undefined;
  }

  answer(text: string, at: number) {
    this.lastAnswer = text;
    if (this.partial !== undefined) {
      this.patch<AssistantTextRow>(this.partial, (row) => ({ ...row, text, state: "complete" }));
      this.partial = undefined;
    } else if (text) {
      this.ensureTurn(at);
      this.put({ ...this.base(at), kind: "assistantText", text, state: "complete" });
    }
  }

  tool(id: string, name: string, input: Record<string, unknown>, at: number) {
    this.ensureTurn(at);
    // 执行时由工具行提供名称和审批状态，结束后回到等待下一步。
    this.updateProgress({ phase: "waiting" });
    this.createToolRow(id, name, input, at, "running");
  }

  result(id: string, text: string, failed: boolean, at: number) {
    const rowId = this.toolRows.get(id);
    if (rowId === undefined) return;
    this.patch<ToolCallRow>(rowId, (row) => ({
      ...row,
      status: failed ? "error" : "success",
      endedAt: at,
      output: { text: truncate(text) },
      ...(failed ? { error: { code: "tool_error", message: truncate(text) } } : {}),
    }));
  }
  protected override onTurnClosed() {
    this.partial = undefined;
  }
}
