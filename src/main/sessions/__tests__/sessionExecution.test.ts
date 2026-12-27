// 公开执行入口覆盖早到结果、发送失败与串回合；外部 CLI 以边界传输替代。
import { describe, expect, it, vi } from "vitest";
import type { ChatSendParams } from "../../../shared/types.js";
import { SessionExecutionService } from "../sessionExecutionService.js";

const params: ChatSendParams = { agent: "codex", sessionKey: "session", projectPath: "/project", permissionMode: "read-only", text: "research" };

describe("会话执行入口", () => {
  it("send 尚未返回时的真实失败不会被 idle 覆盖成成功", async () => {
    const service = new SessionExecutionService({ prepare: async (input) => input, interrupt: async () => {}, failedToSend: () => {}, finishedSending: () => {},
      send: async (input) => { service.acceptOutcome({ sessionKey: input.sessionKey, agent: input.agent, executionTurnId: input.executionTurnId!, outcome: "failed", text: "", error: "quota" }); return { sessionKey: input.sessionKey }; },
    });
    const result = await service.execute(params, { root: "/project" }, new AbortController().signal);
    expect(result.outcome).toBe("failed");
    expect(result.error).toBe("quota");
  });

  it("发送失败释放会话，可以再次尝试且不遗留等待", async () => {
    const service = new SessionExecutionService({ prepare: async () => { throw new Error("invalid attachment"); }, send: async () => ({ sessionKey: "session" }), interrupt: async () => {}, failedToSend: () => {}, finishedSending: () => {} });
    await expect(service.execute(params, { root: "/project" }, new AbortController().signal)).rejects.toThrow("invalid attachment");
    await expect(service.execute(params, { root: "/project" }, new AbortController().signal)).rejects.toThrow("invalid attachment");
  });
});

it("取消未获原生确认时保留锁，迟到可信终态才解锁", async () => {
  vi.useFakeTimers();
  let turnId = "";
  const abort = new AbortController();
  const service = new SessionExecutionService({ prepare: async (input) => input, send: async (input) => { turnId = input.executionTurnId!; return { sessionKey: input.sessionKey }; }, interrupt: async () => {}, failedToSend: () => {}, finishedSending: () => {} });
  try {
    const result = service.execute(params, { root: "/project" }, abort.signal);
    const rejection = expect(result).rejects.toThrow("未收到原生中断确认");
    await vi.advanceTimersByTimeAsync(0);
    abort.abort();
    await vi.advanceTimersByTimeAsync(30_000);
    await rejection;
    await expect(service.send(params)).rejects.toThrow("中断未确认");
    service.acceptOutcome({ sessionKey: params.sessionKey, agent: "codex", executionTurnId: turnId, outcome: "cancelled", text: "" });
    expect(await service.send(params)).toEqual({ sessionKey: params.sessionKey });
  } finally { vi.useRealTimers(); }
});

it("窗口重开使用新 key，原生会话仍共享协作占用与普通回合锁", async () => {
  let turnId = "";
  const service = new SessionExecutionService({ prepare: async (input) => input, send: async (input) => { turnId = input.executionTurnId!; return { sessionKey: input.sessionKey }; }, interrupt: async () => {}, failedToSend: () => {}, finishedSending: () => {} });
  const nativeId = "native-source";
  const alias = { ...params, sessionKey: "new-window-key", resumeSessionId: nativeId };
  service.reserve(params.sessionKey, "run", `codex:${nativeId}`);
  await expect(service.send(alias)).rejects.toThrow("协作");
  service.release(params.sessionKey, "run");
  await service.send(alias);
  expect(() => service.reserve(params.sessionKey, "run", `codex:${nativeId}`)).toThrow("活动");
  service.acceptOutcome({ sessionKey: alias.sessionKey, agent: "codex", executionTurnId: turnId, outcome: "succeeded", text: "" });
  expect(() => service.reserve(params.sessionKey, "run", `codex:${nativeId}`)).not.toThrow();
});

it("子会话执行在发送前即标记并在结束后保留，仅在用户主动发送或关闭时清除", async () => {
  let turnId = "";
  let seenDuringSend = false;
  let service!: SessionExecutionService;
  service = new SessionExecutionService({
    prepare: async (input) => input,
    interrupt: async () => {},
    failedToSend: () => {},
    finishedSending: () => {},
    send: async (input) => {
      turnId = input.executionTurnId!;
      seenDuringSend = service.isSubSession(input.sessionKey);
      return { sessionKey: input.sessionKey };
    },
  });
  const pending = service.execute(params, { root: "/project" }, new AbortController().signal, undefined, undefined, { subSession: true });
  await vi.waitFor(() => expect(turnId).not.toBe(""));
  expect(seenDuringSend).toBe(true);
  expect(service.isSubSession(params.sessionKey)).toBe(true);
  // 子会话仍忙碌时被拒绝的普通发送不能误清子会话标记。
  await expect(service.send(params)).rejects.toThrow("活动回合");
  expect(service.isSubSession(params.sessionKey)).toBe(true);

  service.acceptOutcome({ sessionKey: params.sessionKey, agent: "codex", executionTurnId: turnId, outcome: "succeeded", text: "done" });
  await pending;
  // 回合结束后保留标记，避免迟到 idle/error 或后台唤醒被误判为主会话。
  expect(service.isSubSession(params.sessionKey)).toBe(true);

  // 用户手动发送普通消息后清除子会话标记。
  await service.send(params);
  expect(seenDuringSend).toBe(false);
  expect(service.isSubSession(params.sessionKey)).toBe(false);
  service.acceptOutcome({ sessionKey: params.sessionKey, agent: "codex", executionTurnId: turnId, outcome: "succeeded", text: "user-done" });

  // 非子会话 execute（如协作规划／汇总）不置位；子会话关闭时 forgetSession 清理标记。
  const childPending = service.execute(params, { root: "/project" }, new AbortController().signal, undefined, undefined, { subSession: true });
  await vi.waitFor(() => expect(service.isSubSession(params.sessionKey)).toBe(true));
  service.acceptOutcome({ sessionKey: params.sessionKey, agent: "codex", executionTurnId: turnId, outcome: "succeeded", text: "child-2" });
  await childPending;
  service.forgetSession(params.sessionKey);
  expect(service.isSubSession(params.sessionKey)).toBe(false);
});
