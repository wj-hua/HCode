// 接入层回归。只用临时目录和模拟模型，禁止向真实服务投递。
import { expect, it } from "vitest";
import { parseChannel, resolveChannel } from "../api/channels.js";
import { HarnessProjector } from "../harness/projector.js";

const input = {
  id: "one",
  name: "渠道",
  protocol: "chat" as const,
  baseURL: "https://example.invalid/v1",
  models: ["flash"],
  efforts: ["high"],
  contextWindow: 10000,
};
it("拒绝无加密远端、URL 凭据、重复模型和不存在的渠道，禁止换端点继承密钥", () => {
  for (const baseURL of ["bad-url", "http://example.invalid", "https://user@example.invalid", "https://example.invalid/?key=test"]) {
    expect(() => parseChannel({ ...input, baseURL })).toThrow("请检查");
  }
  expect(() => parseChannel({ ...input, models: ["flash", "flash"] })).toThrow();
  const saved = parseChannel(input);
  expect(() => resolveChannel([saved], "two/flash")).toThrow();
  expect(() => parseChannel({ ...input, baseURL: "https://other.invalid" }, saved)).toThrow();
});
it("历史和实时共用行，屏蔽宿主注入并保留失败终态", () => {
  const rows = new HarnessProjector();
  rows.consume({ type: "turn/start", time: 1, data: {} });
  rows.consume({ type: "user/message", time: 2, data: { source: { kind: "system" }, content: [{ type: "text", text: "hidden" }] } });
  rows.consume({ type: "user/message", time: 3, data: { source: { kind: "user" }, content: [{ type: "text", text: "hello" }] } });
  rows.delta("wor");
  rows.consume({ type: "assistant/message", time: 4, data: { message: { content: [{ type: "text", text: "world" }] } } });
  rows.consume({ type: "turn/end", time: 5, data: { reason: { kind: "error" } } });
  expect(rows.snapshot().filter((row) => row.kind === "assistantText" && row.state !== "failed")).toHaveLength(1);
  expect(JSON.stringify(rows.snapshot())).not.toContain("hidden");
  expect(rows.snapshot()[0]).toMatchObject({ state: "failed" });
});

it("Harness 图片按消息原序显示，纯图插话保留附件，损坏内容给出提示", () => {
  const rows = new HarnessProjector();
  const send = (content: unknown[]) => rows.consume({ type: "user/message", time: 2, data: { source: { kind: "user" }, content } });
  const png = { type: "image", mediaType: "image/png", data: "iVBORw0KGgo=" };
  rows.consume({ type: "turn/start", time: 1, data: {} });
  send([{ type: "text", text: "下一步报纸收集" }, { ...png, name: "1.png" }, { ...png, name: "2.png" }]);
  send([png]);
  send([{ type: "image", unavailable: true }, { ...png, mediaType: "text/html" }, { ...png, data: "invalid!" }]);
  const messages = rows.snapshot().filter(row => row.kind === "userInput");
  expect(messages[0]).toMatchObject({ text: "下一步报纸收集", attachments: [
    { fileName: "1.png", ref: "data:image/png;base64,iVBORw0KGgo=" }, { fileName: "2.png" },
  ] });
  expect(messages[1]).toMatchObject({ guided: true, text: "", attachments: [{ mime: "image/png", fileName: "图片" }] });
  expect(messages[2]?.text).toContain("图片无法加载");
  expect(messages[2]?.attachments).toBeUndefined();
});
