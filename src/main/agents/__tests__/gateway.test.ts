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
it("地址错误、提供商 ID、重复模型和窗口大小分别提示，不回显凭据", () => {
  for (const baseURL of ["bad-url", "ftp://example.invalid", "http://example.invalid/#", "https://user@example.invalid", "https://example.invalid/?key=test"]) {
    expect(() => parseChannel({ ...input, baseURL })).toThrow("基础 URL");
  }
  expect(() => parseChannel({ ...input, id: "Invalid Name" })).toThrow("提供商 ID");
  expect(() => parseChannel({ ...input, models: ["flash", "flash"] })).toThrow("模型 ID 不能重复");
  expect(() => parseChannel({ ...input, options: [{ id: "flash", contextWindow: 0 }] })).toThrow("第 1 个模型的上下文窗口");
  expect(() => parseChannel({ ...input, options: [{ id: "flash", maxOutputTokens: -1 }] })).toThrow("最大输出");
  expect(() => parseChannel({ ...input, models: ["bad name"] })).toThrow("第 1 个模型的 ID");
});

it("HTTP 获取和保存只接受当前地址的确认，HTTPS 和回环地址无需确认", () => {
  const baseURL = "http://gateway.invalid:18082/v1";
  for (const discovery of [true, false]) {
    const draft = { ...input, baseURL, models: discovery ? [] : input.models };
    expect(() => parseChannel(draft, undefined, discovery)).toThrow("确认 HTTP");
    for (const confirmedHttpURL of [baseURL + "/other", baseURL.replace("18082", "80"), baseURL.replace("gateway", "other")]) {
      expect(() => parseChannel({ ...draft, confirmedHttpURL }, undefined, discovery)).toThrow("确认 HTTP");
    }
    const approved = parseChannel({ ...draft, baseURL: baseURL + "/", confirmedHttpURL: baseURL }, undefined, discovery);
    expect(approved).toEqual(draft);
  }
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    const local = "http://" + host + ":8080/v1";
    expect(parseChannel({ ...input, baseURL: local }).baseURL).toBe(local);
  }
});

it("拒绝不存在的渠道，禁止换端点继承密钥", () => {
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
