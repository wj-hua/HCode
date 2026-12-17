// 回归图片后跟工具和说明时，历史折叠导致原图消失的问题。
import { expect, it } from "vitest";
import type { ConversationRow } from "@hcode/shared/types";
import { buildConversationTurnRenderUnits } from "@/v4/conversationTurnRenderUnits.js";

it("同轮多张图和最终答复独立于已工作折叠区", () => {
  const base = { turnId: "turn", createdAt: 1, createdAtSeq: 1 };
  const image = { ...base, kind: "assistantText", state: "complete", generatedImage: { ref: "api/media/signed" }, text: "已生成图片" } as const;
  const rows: ConversationRow[] = [
    { ...image, rowId: 1 },
    { ...base, rowId: 2, kind: "reasoning", state: "complete", text: "过程" },
    { ...image, rowId: 3 },
    { ...base, rowId: 4, kind: "assistantText", state: "complete", text: "效果图见上方" },
  ];
  const flow = buildConversationTurnRenderUnits(rows)[0]!.workSegments!.flatMap(segment => segment.flowItems);
  expect(flow.map(item => item.kind)).toEqual(["assistantText", "assistantHistory", "assistantText", "assistantText"]);
});
