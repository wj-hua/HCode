// 通过公开 store 动作验证插话：只替换 Electron IPC 与界面通知边界，未投递的内容必须回到队列。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, type ChatSteerResult } from "@hcode/shared/types";

const { invoke, notify } = vi.hoisted(() => ({ invoke: vi.fn(), notify: vi.fn() }));
vi.mock("../bridge", () => ({ hcode: { invoke, on: vi.fn() } }));
vi.mock("@/components/ui/toast.js", () => ({ toast: notify }));
import { useAppStore, type Conversation } from "./appStore";

const VIEW = "view";

function runningConversation(extra: Partial<Conversation> = {}): Conversation {
  return {
    viewId: VIEW, agent: "claude", projectPath: "/project", sessionId: "native", sessionKey: "live", rows: [], loading: false,
    runState: "running", permissionMode: "default", model: "", effort: "", codexSpeed: "", queue: [], ...extra,
  };
}

function deferredSteer() {
  let settle!: (result: ChatSteerResult) => void;
  invoke.mockImplementation((channel: string) => {
    if (channel === "chat:steer") return new Promise<ChatSteerResult>((resolve) => { settle = resolve; });
    if (channel === "chat:send") return Promise.resolve({ sessionKey: "live" });
    throw new Error(`未配置的 IPC: ${channel}`);
  });
  return (result: ChatSteerResult) => settle(result);
}

const conversation = () => useAppStore.getState().conversations[VIEW]!;

beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  invoke.mockReset();
  notify.mockReset();
  useAppStore.setState({ settings: { ...DEFAULT_SETTINGS, notifyOnFinish: false }, conversations: { [VIEW]: runningConversation() }, activeViewId: VIEW });
});

describe("回合中插话", () => {
  it("等待投递期间显示在插话列表，投递后移除且不进入队列", async () => {
    const settle = deferredSteer();
    useAppStore.getState().steer("只跑第一条", [], []);
    expect(invoke).toHaveBeenCalledWith("chat:steer", { sessionKey: "live", text: "只跑第一条" });
    expect(conversation().steering?.map((item) => item.text)).toEqual(["只跑第一条"]);
    settle({ delivered: true });
    await vi.waitFor(() => expect(conversation().steering).toEqual([]));
    expect(conversation().queue).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });

  it("未投递时提示原因并放回队列；用户已停止时保持暂停，不自动发送", async () => {
    const settle = deferredSteer();
    useAppStore.getState().steer("顺便改文案", [], []);
    useAppStore.setState({ conversations: { [VIEW]: { ...conversation(), runState: "idle", queuePaused: "stopped" } } });
    settle({ delivered: false, reason: "已停止，插话未送达" });
    await vi.waitFor(() => expect(conversation().queue.map((item) => item.text)).toEqual(["顺便改文案"]));
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("已停止，插话未送达"), expect.anything());
    expect(invoke).not.toHaveBeenCalledWith("chat:send", expect.anything());
  });

  it("回合恰好结束导致未投递时，会话已空闲就立即作为新消息发送", async () => {
    const settle = deferredSteer();
    useAppStore.getState().steer("再加一个测试", [], []);
    useAppStore.setState({ conversations: { [VIEW]: { ...conversation(), runState: "idle" } } });
    settle({ delivered: false, reason: "当前没有进行中的回合" });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("chat:send", expect.objectContaining({ sessionKey: "live", text: "再加一个测试" })));
    expect(conversation().queue).toEqual([]);
  });

  it("斜杠命令、对比组和不支持插话的 CLI 直接排队，不请求插话", () => {
    deferredSteer();
    useAppStore.getState().steer("/compact", [], []);
    useAppStore.setState({ conversations: { [VIEW]: { ...runningConversation({ agent: "agy" }), queue: conversation().queue } } });
    useAppStore.getState().steer("换个思路", [], []);
    useAppStore.setState({ conversations: { [VIEW]: { ...runningConversation({ compareId: "group" }), queue: conversation().queue } } });
    useAppStore.getState().steer("对比组里的消息", [], []);
    expect(conversation().queue.map((item) => item.text)).toEqual(["/compact", "换个思路", "对比组里的消息"]);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("排队消息可以立即插话，并从队列中取出", () => {
    deferredSteer();
    useAppStore.setState({ conversations: { [VIEW]: runningConversation({ agent: "codex", queue: [{ id: "q1", text: "先处理报错", images: [], files: [] }] }) } });
    useAppStore.getState().steerQueued("q1");
    expect(conversation().queue).toEqual([]);
    expect(conversation().steering?.map((item) => item.id)).toEqual(["q1"]);
    expect(invoke).toHaveBeenCalledWith("chat:steer", { sessionKey: "live", text: "先处理报错" });
  });
});

describe("Codex 异步回答", () => {
  const question = { id: "question-1", title: "提交吗？", options: ["提交", "保留"] };
  function setup(runState: Conversation["runState"]) {
    const conv = runningConversation({ agent: "codex", runState, rows: [{
      kind: "assistantText", turnId: "turn", rowId: 1, createdAt: 1, createdAtSeq: 1,
      state: "complete", text: "提交吗？", asyncQuestions: [question],
    }] });
    useAppStore.setState({ activeViewId: "other", conversations: { [VIEW]: conv } });
  }
  const reply = () => useAppStore.getState().answerAsyncQuestion(VIEW, question.id, "保留");

  it("运行中只向题目的会话投递一次，并保留运行态", async () => {
    setup("running");
    const settle = deferredSteer();
    const pending = reply();
    await reply();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("chat:steer", { sessionKey: "live", text: expect.stringContaining('"answer":"保留"') });
    settle({ delivered: true });
    await pending;
    expect(conversation().runState).toBe("running");
    expect(conversation().asyncAnswerStates?.[question.id]).toBe("sent");
  });

  it("只附图片也能作答，运行中和空闲时图片都随原生回复送出", async () => {
    const image = { data: "aW1n", mimeType: "image/png", name: "截图.png" };
    const expected = expect.objectContaining({ sessionKey: "live", text: expect.stringContaining('"answer":"见附图"'), images: [image] });
    const replyWithImage = () => useAppStore.getState().answerAsyncQuestion(VIEW, question.id, "", [image]);
    setup("running");
    invoke.mockResolvedValueOnce({ delivered: true });
    await replyWithImage();
    expect(invoke).toHaveBeenLastCalledWith("chat:steer", expected);
    setup("idle");
    invoke.mockResolvedValueOnce({});
    await replyWithImage();
    expect(invoke).toHaveBeenLastCalledWith("chat:send", expected);
    expect(conversation().asyncAnswerStates?.[question.id]).toBe("sent");
  });

  it("没有文字和图片时拒绝提交", async () => {
    setup("running");
    await expect(useAppStore.getState().answerAsyncQuestion(VIEW, question.id, " ")).rejects.toThrow("当前问题已不可回复");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("关闭提问不发送任何内容，也不改动正在发送的回答", async () => {
    setup("running");
    useAppStore.getState().dismissAsyncQuestion(VIEW, question.id);
    expect(conversation().asyncAnswerStates?.[question.id]).toBe("dismissed");
    expect(invoke).not.toHaveBeenCalled();
    setup("running");
    const settle = deferredSteer();
    const pending = reply();
    useAppStore.getState().dismissAsyncQuestion(VIEW, question.id);
    expect(conversation().asyncAnswerStates?.[question.id]).toBe("sending");
    settle({ delivered: true });
    await pending;
  });

  it("投递被拒保留问题，回合结束后可重试为新消息", async () => {
    setup("running");
    invoke.mockResolvedValueOnce({ delivered: false, reason: "回合已结束" });
    await expect(reply()).rejects.toThrow("回合已结束");
    expect(conversation().asyncAnswerStates?.[question.id]).toBeUndefined();
    useAppStore.setState({ conversations: { [VIEW]: { ...conversation(), runState: "idle" } } });
    invoke.mockResolvedValueOnce({});
    await reply();
    expect(invoke).toHaveBeenLastCalledWith("chat:send", expect.objectContaining({ sessionKey: "live", text: expect.stringContaining("提交吗？") }));
  });
});

describe("对话内提问附图", () => {
  const image = { data: "aW1n", mimeType: "image/png", name: "截图.png" };
  const answer = { interactionId: "ask-1", decision: { decision: "allow" as const, updatedInput: { answers: { "能发截图吗？": "见附图" } } } };
  const reply = () => useAppStore.getState().answerWithImages("live", answer, "「能发截图吗？」附图 1 张", [image]);

  it("答案和图片在同一次请求里提交，投递后不进入队列", async () => {
    const settle = deferredSteer();
    const pending = reply();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("chat:steer", { sessionKey: "live", text: "「能发截图吗？」附图 1 张", images: [image], answer });
    settle({ delivered: true });
    await pending;
    expect(conversation().queue).toEqual([]);
  });

  it("图片未投递时只把图片退回队列，不重复携带答案", async () => {
    const settle = deferredSteer();
    const pending = reply();
    settle({ delivered: false, reason: "当前 Claude CLI 版本不支持停止时撤回插话" });
    await pending;
    expect(conversation().queue).toEqual([{ id: expect.any(String), text: "「能发截图吗？」附图 1 张", images: [image], files: [] }]);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("已加入待发送队列"), expect.anything());
  });

  it("会话已关闭时报告原因，不发送", async () => {
    await expect(useAppStore.getState().answerWithImages("gone", answer, "附图", [image])).rejects.toThrow("会话已关闭");
    expect(invoke).not.toHaveBeenCalled();
  });
});
