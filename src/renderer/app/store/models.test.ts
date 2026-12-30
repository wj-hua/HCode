import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "@hcode/shared/types";
const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("../bridge", () => ({ hcode: { invoke, on: vi.fn() } }));
vi.mock("@/components/ui/toast.js", () => ({ toast: vi.fn() }));
import { toast } from "@/components/ui/toast.js";
import { useAppStore } from "./appStore";

beforeEach(() => {
  invoke.mockReset();
  useAppStore.setState({ settings: DEFAULT_SETTINGS, agentStatuses: null, models: {}, modelsLoading: {}, modelErrors: {}, conversations: {}, activeViewId: null });
});

it("默认 CLI 不可用时草稿使用已安装的 CLI，已有会话保留原 CLI", async () => {
  invoke.mockImplementation(async (channel) => {
    if (channel === "agent:status") return [
      { kind: "claude", found: false },
      { kind: "codex", found: true },
      { kind: "agy", found: false },
    ];
    return [];
  });
  const store = useAppStore.getState();
  store.newChat("/history", "claude");
  const history = useAppStore.getState().activeViewId!;
  useAppStore.setState((state) => ({
    conversations: { ...state.conversations, [history]: { ...state.conversations[history]!, sessionId: "existing" } },
  }));
  store.newChat("/draft");
  const draft = useAppStore.getState().activeViewId!;

  await store.refreshAgentStatuses();

  expect(useAppStore.getState().conversations[history]?.agent).toBe("claude");
  expect(useAppStore.getState().conversations[draft]?.agent).toBe("codex");
  expect(useAppStore.getState().settings.defaultAgent).toBe("claude");
  store.newChat("/new");
  const state = useAppStore.getState();
  expect(state.conversations[state.activeViewId!]?.agent).toBe("codex");
});

describe("沿用上次手动选择的模型", () => {
  beforeEach(() => {
    invoke.mockImplementation(async (channel, patch) => {
      if (channel === "settings:set") {
        const { settings } = useAppStore.getState();
        return { ...settings, lastSelectedModels: { ...settings.lastSelectedModels, ...patch.lastSelectedModels } };
      }
      if (channel === "agent:models") return [];
    });
    useAppStore.setState({ settings: {
      ...DEFAULT_SETTINGS,
      defaultModels: { ...DEFAULT_SETTINGS.defaultModels, codex: "fixed-codex", claude: "sonnet" },
      defaultModelModes: { ...DEFAULT_SETTINGS.defaultModelModes, codex: "lastSelected" },
    } });
  });

  it("聊天框手动选择后新会话沿用，不改变已有会话", async () => {
    useAppStore.getState().newChat("/first", "codex");
    const first = useAppStore.getState().activeViewId!;
    expect(useAppStore.getState().conversations[first]?.model).toBe("fixed-codex");
    await useAppStore.getState().setModel("selected-codex");
    expect(invoke).toHaveBeenCalledWith("settings:set", { lastSelectedModels: { codex: "selected-codex" } });
    useAppStore.getState().newChat("/second", "codex");
    const second = useAppStore.getState().activeViewId!;
    expect(useAppStore.getState().conversations[second]?.model).toBe("selected-codex");
    await useAppStore.getState().setModel("");
    useAppStore.getState().newChat("/third", "codex");
    expect(useAppStore.getState().conversations[useAppStore.getState().activeViewId!]?.model).toBe("");
    expect(useAppStore.getState().conversations[first]?.model).toBe("selected-codex");
  });

  it("固定模型保持固定，手动记录按 CLI 隔离，切换 CLI 草稿也沿用", async () => {
    useAppStore.getState().newChat("/first", "claude");
    await useAppStore.getState().setModel("opus");
    useAppStore.getState().newChat("/second", "claude");
    expect(useAppStore.getState().conversations[useAppStore.getState().activeViewId!]?.model).toBe("sonnet");
    useAppStore.getState().setDraftAgent("codex");
    await useAppStore.getState().setModel("selected-codex");
    useAppStore.getState().newChat("/third", "claude");
    useAppStore.getState().setDraftAgent("codex");
    expect(useAppStore.getState().conversations[useAppStore.getState().activeViewId!]?.model).toBe("selected-codex");
    expect(useAppStore.getState().settings.lastSelectedModels).toEqual({ claude: "opus", codex: "selected-codex" });
  });
});

describe("模型列表读取与重试", () => {
  it("失败原因可见，失败不缓存为默认列表；重试可以成功读取", async () => {
    invoke.mockRejectedValueOnce(new Error("Codex 尚未登录"));
    await useAppStore.getState().loadModels("codex");
    expect(useAppStore.getState().modelErrors.codex).toBe("Codex 尚未登录");
    expect(useAppStore.getState().models.codex).toBeUndefined();
    expect(useAppStore.getState().modelsLoading.codex).toBe(false);
    const models = [{ value: "custom/model", label: "提供商 · 模型" }];
    invoke.mockResolvedValueOnce(models);
    await useAppStore.getState().loadModels("codex");
    expect(useAppStore.getState().models.codex).toEqual(models);
    expect(useAppStore.getState().modelErrors.codex).toBeUndefined();
  });
  it("成功列表复用缓存，显式刷新能够更新新配置", async () => {
    invoke.mockResolvedValueOnce([{ value: "old", label: "旧模型" }]);
    await useAppStore.getState().loadModels("codex");
    await useAppStore.getState().loadModels("codex");
    expect(invoke).toHaveBeenCalledTimes(1);
    invoke.mockResolvedValueOnce([{ value: "new", label: "新模型" }]);
    await useAppStore.getState().loadModels("codex", true);
    expect(invoke).toHaveBeenLastCalledWith("agent:models", "codex", true);
    expect(useAppStore.getState().models.codex?.[0]?.value).toBe("new");
  });
  it("CLI 路径改变时丢弃旧请求结果并读取新路径的模型", async () => {
    let complete!: (value: unknown) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
    const loading = useAppStore.getState().loadModels("codex");
    useAppStore.setState({ settings: { ...DEFAULT_SETTINGS, agentPaths: { ...DEFAULT_SETTINGS.agentPaths, codex: "/new/codex" } } });
    invoke.mockResolvedValueOnce([{ value: "new", label: "新模型" }]);
    complete([{ value: "old", label: "旧模型" }]);
    await loading;
    await vi.waitFor(() => expect(useAppStore.getState().models.codex?.[0]?.value).toBe("new"));
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it("读取 agy 模型列表后自动迁移会话里旧版带强度后缀的模型选择", async () => {
    useAppStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        defaultModels: { ...DEFAULT_SETTINGS.defaultModels, agy: "gemini-4-hydrogen-high" },
      },
    });
    useAppStore.getState().newChat("/first", "agy");
    const viewId = useAppStore.getState().activeViewId!;
    expect(useAppStore.getState().conversations[viewId]?.model).toBe("gemini-4-hydrogen-high");

    invoke.mockResolvedValueOnce([
      { value: "", label: "默认模型", efforts: ["low", "medium", "high", "xhigh"] },
      { value: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", efforts: ["low", "medium", "high", "xhigh"] },
    ]);
    await useAppStore.getState().loadModels("agy");
    expect(useAppStore.getState().conversations[viewId]).toMatchObject({
      model: "gemini-4-hydrogen",
      effort: "high",
    });
  });
});

it("有委派运行时主进程拒绝切权，输入框应保留原模式并提示原因", async () => {
  const store = useAppStore.getState();
  store.newChat("/review", "claude");
  const viewId = useAppStore.getState().activeViewId!;
  const conversation = useAppStore.getState().conversations[viewId]!;
  useAppStore.setState({ conversations: { [viewId]: { ...conversation, sessionKey: "main", permissionMode: "default" } } });
  invoke.mockRejectedValueOnce(new Error("请先停止 AI 调用"));
  expect(await store.setPermissionMode("bypassPermissions")).toBe(false);
  expect(useAppStore.getState().conversations[viewId]?.permissionMode).toBe("default");
  expect(toast).toHaveBeenCalledWith(expect.stringContaining("请先停止 AI 调用"), { variant: "warning" });
  invoke.mockResolvedValueOnce(undefined);
  expect(await store.setPermissionMode("acceptEdits")).toBe(true);
  expect(useAppStore.getState().conversations[viewId]?.permissionMode).toBe("acceptEdits");
});
