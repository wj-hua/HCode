// 使用 SDK 流替身验证 Claude 真实 Provider 的新建、续接、身份登记和只读工具限制。
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { TurnOutcome } from "../../../../shared/collaboration.js";
import type { AgentSendParams } from "../../types.js";
import { ClaudeAgent } from "../claudeAgent.js";

const sdk = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", async original => ({
  ...await original<typeof import("@anthropic-ai/claude-agent-sdk")>(), query: sdk.query,
}));
vi.mock("../claudeHistory.js", () => ({
  ClaudeHistory: class { async loadRecords() { return []; } stopWatching() {} invalidate() {} },
}));

const outcomes: TurnOutcome[] = [];
const agent = new ClaudeAgent({
  rows() {}, state() {}, permission() {}, permissionResolved() {}, quotaStale() {}, commands() {}, indexChanged() {},
  turnOutcome: outcome => outcomes.push(outcome),
}, () => ({}), () => "");
vi.spyOn(agent, "getStatus").mockResolvedValue({ kind: "claude", path: "/mock/claude", found: true });
afterEach(() => { agent.dispose(); outcomes.length = 0; sdk.query.mockReset(); });

function request(): AgentSendParams {
  return { agent: "claude", text: "合成问题", sessionKey: randomUUID(), projectPath: "/mock", permissionMode: "default" };
}

/** 仅在收到正文后回传 SDK 的 init 和 result；允许模拟 SDK 切换身份。 */
function transport(changeId = false) {
  sdk.query.mockImplementation(({ prompt, options }) => {
    const sessionId = changeId ? randomUUID() : options.sessionId ?? options.resume;
    return {
      close() {}, async getContextUsage() { return {}; },
      async *[Symbol.asyncIterator]() {
        await (prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]().next();
        yield { type: "system", subtype: "init", session_id: sessionId, uuid: randomUUID() };
        yield { type: "result", subtype: "success", session_id: sessionId, result: "合成答复", uuid: randomUUID(),
          is_error: false, usage: { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } };
      },
    };
  });
}

it.each([false, true])("Claude 在启动前登记身份，研究模式 %s", async research => {
  transport();
  const gate = Promise.withResolvers<void>();
  const checkpoint = vi.fn(async (_id: string) => gate.promise);
  const base = request();
  const sending = agent.send({ ...base, onNativeSession: checkpoint, ...(research && { research: { root: base.projectPath } }) });
  await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledOnce());
  expect(sdk.query).not.toHaveBeenCalled();
  gate.resolve();
  await sending;
  const options = sdk.query.mock.calls[0]![0].options;
  const id = checkpoint.mock.calls[0]![0];
  expect(options.sessionId).toBe(id);
  expect(options.resume).toBeUndefined();
  if (research) expect(options).toMatchObject({ tools: [], strictMcpConfig: true, settingSources: [] });
  else expect(options.canUseTool).toBeTypeOf("function");
  await vi.waitFor(() => expect(outcomes[0]).toMatchObject({ outcome: "succeeded", nativeSessionId: id }));
});

it("Claude 续接登记原 ID，不能同时指定新身份", async () => {
  transport();
  const resumeSessionId = randomUUID();
  const checkpoint = vi.fn(async () => {});
  await agent.send({ ...request(), resumeSessionId, onNativeSession: checkpoint });
  expect(checkpoint).toHaveBeenCalledWith(resumeSessionId);
  expect(sdk.query.mock.calls[0]![0].options.resume).toBe(resumeSessionId);
  expect(sdk.query.mock.calls[0]![0].options.sessionId).toBeUndefined();
});

it("Claude 登记失败不能启动 SDK，身份不符的结果不能报成功", async () => {
  transport(true);
  await expect(agent.send({ ...request(), onNativeSession: async () => { throw new Error("已撤销"); } })).rejects.toThrow("已撤销");
  expect(sdk.query).not.toHaveBeenCalled();
  await agent.send({ ...request(), onNativeSession: async () => {} });
  await vi.waitFor(() => expect(outcomes[0]).toMatchObject({ outcome: "failed", text: "" }));
});

it("SDK 目录不可用时保留普通会话的内置选项，但不将预设当成已确认的推理档位", async () => {
  sdk.query.mockReturnValue({ supportedModels: async () => [], close: vi.fn() });
  const fallback = (await agent.listModels(true)).find(model => model.value === "opus");
  expect(fallback?.efforts).toContain("high");
  expect(fallback?.presetEfforts).toBe(true);
  sdk.query.mockReturnValue({
    supportedModels: async () => [{ value: "opus", displayName: "Opus", supportedEffortLevels: ["low"] }], close: vi.fn(),
  });
  const live = (await agent.listModels(true)).find(model => model.value === "opus");
  expect(live?.efforts).toEqual(["low"]);
  expect(live?.presetEfforts).toBeUndefined();
});
