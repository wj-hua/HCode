// 选模界面按稳定 ID 处理搜索、同名模型与手填行，不依赖用户机器上的真实配置。
import { expect, it } from "vitest";
import { applySelection, editableModels, offlineModels, presetDraft } from "./apiModelDraft";
import { apiMenuItems, apiModelTrigger } from "../composer/apiModelMenu";

it("更新模型保留目录外的手动行、旧参数和顺序，丢弃未勾选的候选", () => {
  const original = [{ id: "local" }, { id: "keep", name: "保留", contextWindow: 4096 }, { id: "drop" }];
  expect(applySelection(original, ["drop", "keep", "new", "new"], new Set(["keep", "new"]))).toEqual([
    original[0],
    original[1],
    { id: "new" },
  ]);
  expect(original).toHaveLength(3);
});
it("旧渠道的容量与思考档位成为各模型可编辑的初始值", () => {
  const rows = editableModels({
    id: "gateway",
    name: "本地",
    protocol: "chat",
    baseURL: "https://example.invalid/v1",
    models: ["org/test"],
    efforts: ["low"],
    contextWindow: 8000,
  });
  expect(rows[0]).toMatchObject({ id: "org/test", efforts: ["low"], contextWindow: 8000 });
});
it("同名提供商按 ID 区分，已有会话只允许同一提供商切换，模型 ID 可含斜线", () => {
  const models = ["first/org/model", "second/org/model", "first/pro"].map((value) => ({
    value,
    label: "服务 · 模型",
    providerName: "服务",
    modelName: "模型",
  }));
  expect(apiMenuItems(models).map((item) => item.section)).toEqual(["服务 · first", "服务 · second", "服务 · first"]);
  expect(apiMenuItems(models, "first/removed").map((item) => item.value)).toEqual(["first/org/model", "first/pro"]);
  expect(apiMenuItems(models, "")).toEqual([]);
});

it("模板仅预填端点和协议，套餐选择和在线模型分开，换地址不再提供原目录", () => {
  const draft = presetDraft("minimax-cn");
  expect(draft).toMatchObject({ id: "minimax-cn", models: [], protocol: "anthropic" });
  expect(offlineModels(draft, draft.id)?.length).toBeGreaterThan(0);
  expect(offlineModels({ ...draft, baseURL: "https://other.invalid" }, draft.id)).toBeUndefined();
  expect(presetDraft("")).toMatchObject({ id: "", baseURL: "", models: [] });
  const shared = presetDraft("qwen-token-plan-individual-cn");
  expect(offlineModels({ ...shared, id: "private" }, shared.id)).toEqual(offlineModels(shared, ""));
  expect(offlineModels({ ...shared, id: "private" }, "")).toBeUndefined();
});

it("按钮优先显示完整模型名，悬浮时显示渠道，未选模型时不泄露上次的供应商", () => {
  const modelName = "deepseek-v4.1-flash-1017";
  const providerName = "通义千问个人版 中国";
  const [item] = apiMenuItems([{ value: "qwen/" + modelName, label: providerName + " · " + modelName, modelName, providerName }]);
  expect(apiModelTrigger(item)).toEqual({ label: modelName, tooltip: modelName + "\n渠道 · " + providerName });
  expect(apiModelTrigger(undefined)).toEqual({ label: "请选择模型", tooltip: "选择模型" });
});

it("别名仅用于显示，提示保留原始模型 ID 和同名渠道的唯一 ID", () => {
  const models = ["a", "b"].map((id) => ({
    value: id + "/org/model", label: "同名 · 模型", providerName: "同名", modelName: "模型",
  }));
  const item = apiMenuItems(models, "b/org/model")[0];
  expect(apiModelTrigger(item)).toEqual({ label: "模型", tooltip: "模型（org/model）\n渠道 · 同名 · b" });
});
