// 本机偏好只依赖浏览器存储。用独立渲染模拟切换来源和重新进入设置，避免触发真实模型目录。
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CODING_SOURCES, INFERENCE_SOURCES, isWorkLoopEffort, type WorkLoopCodingSource } from "@hcode/shared/inference";
import { apiModelSelection, hasApiModel } from "./ApiModelOptions";
import { presetDraft } from "./apiModelDraft";
import { useWorkLoopEffort, useWorkLoopModel, useWorkLoopSource, type WorkLoopTask } from "./useWorkLoopModel";

const storage = new Map<string, string>();
beforeEach(() => {
  storage.clear();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());

/** 保留一次渲染的选择事件，用独立重挂载核对持久化后的可见结果。 */
function renderChoice<Choice>(useChoice: () => Choice) {
  let result: Choice;
  function Selection() {
    result = useChoice();
    return null;
  }
  renderToStaticMarkup(createElement(Selection));
  return result!;
}

const coding = () => renderChoice(() => useWorkLoopSource("coding", CODING_SOURCES));
const analysis = () => renderChoice(() => useWorkLoopSource("analysis", INFERENCE_SOURCES));
const model = (task: WorkLoopTask, source: WorkLoopCodingSource) =>
  renderChoice(() => useWorkLoopModel(task, source, value => value !== "removed"));

const effort = (task: WorkLoopTask, source: WorkLoopCodingSource, id: string, levels = ["low", "medium", "high"]) =>
  renderChoice(() => useWorkLoopEffort(task, source, id, levels));

it("同一模型的分析和编码分别预选 low 和 high，按任务、工具和模型记忆手选档位", () => {
  expect(effort("analysis", "codex", "one").value).toBe("low");
  expect(effort("coding", "codex", "one").value).toBe("high");
  expect(storage.size).toBe(0);
  effort("analysis", "codex", "one").select("medium");
  effort("coding", "codex", "one").select("low");
  expect(effort("coding", "codex", "one").value).toBe("low");
  expect(effort("analysis", "codex", "one").value).toBe("medium");
  expect(effort("analysis", "claude", "one").value).toBe("low");
  expect(effort("analysis", "codex", "two").value).toBe("low");
});

it("手动选择跟随默认后不会重置为推荐值，模型没有推荐档位时不擅自选其他强度", () => {
  effort("coding", "api", "studio/team/pro").select("");
  expect(effort("coding", "api", "studio/team/pro").value).toBe("");
  expect(effort("coding", "api", "other/team/pro").value).toBe("high");
  expect(effort("analysis", "claude", "haiku", []).value).toBe("");
  expect(effort("coding", "agy", "gemini-test", ["medium", "max"]).value).toBe("");
});

it("旧档位消失时要求确认新的选择，不能在刷新时悄悄改档", () => {
  effort("coding", "codex", "one").select("medium");
  const stale = effort("coding", "codex", "one", ["high"]);
  expect(stale).toMatchObject({ missing: true, warning: expect.stringContaining("推理强度") });
  expect(effort("coding", "codex", "one", []).missing).toBe(true);
  stale.select("");
  expect(effort("coding", "codex", "one", [])).toMatchObject({ missing: false, value: "" });
});

it("校验所选模型的档位，CLI 不接受控制字符或参数，API 保留已声明的自定义值", () => {
  expect(isWorkLoopEffort("codex", ["persistent"], "persistent")).toBe(true);
  expect(isWorkLoopEffort("api", ["custom:1"], "custom:1")).toBe(true);
  expect(isWorkLoopEffort("api", [], "high")).toBe(false);
  for (const value of ["", "--help", "high\nfoo", "x=1", " low"]) {
    expect(isWorkLoopEffort("claude", [value], value)).toBe(false);
  }
});

it("自定义 API 读取具体模型的覆盖项，显式空档位不能回退到渠道默认", () => {
  const channels = [{ ...presetDraft(""), id: "studio", models: ["team/pro", "fast", "basic"], efforts: ["low"],
    options: [{ id: "team/pro", efforts: ["high"] }, { id: "basic", efforts: [] }] }];
  expect(apiModelSelection(channels, "studio/team/pro")?.efforts).toEqual(["high"]);
  expect(apiModelSelection(channels, "studio/fast")?.efforts).toEqual(["low"]);
  expect(apiModelSelection(channels, "studio/basic")?.efforts).toEqual([]);
  expect(apiModelSelection(channels, "studio/pro")).toBeUndefined();
});

it("旧编码偏好只预选 Codex，切到其他来源后不串用模型", () => {
  storage.set("hcode.gworkloop.codingModel", "old-model");
  expect(coding().value).toBe("codex");
  expect(model("coding", "codex").value).toBe("old-model");
  coding().select("agy");
  expect(model("coding", "agy").value).toBe("");
  expect(coding().value).toBe("agy");
  expect(analysis().value).toBe("codex");
  expect(model("coding", "codex").value).toBe("old-model");
});

it("轻量分析旧版 agy 选择不回退也不影响编码使用 agy", () => {
  storage.set("hcode.gworkloop.analysisSource", "agy");
  storage.set("hcode.gworkloop.analysisAgy", "gemini-original");
  coding().select("agy");
  expect(analysis()).toMatchObject({ value: "", warning: expect.stringContaining("来源") });
  expect(coding().value).toBe("agy");
  expect(model("coding", "agy").value).toBe("");
  expect(storage.get("hcode.gworkloop.analysisSource")).toBe("agy");
});

it("同一工具的两类任务和各自的模型独立保存", () => {
  analysis().select("claude");
  coding().select("codex");
  for (const task of ["analysis", "coding"] as const) {
    for (const kind of ["codex", "claude"] as const) model(task, kind).select(task + kind);
  }
  expect(coding().value).toBe("codex");
  expect(analysis().value).toBe("claude");
  for (const task of ["analysis", "coding"] as const) {
    for (const kind of ["codex", "claude"] as const) expect(model(task, kind).value).toBe(task + kind);
  }
});

it("轻量分析与编码独立记住 API 的完整渠道与模型，切换回 CLI 不沿用修复模型", () => {
  storage.set("hcode.gworkloop.analysisModel", "studio/team/fast");
  analysis().select("api");
  coding().select("api");
  expect(model("coding", "api").value).toBe("");
  model("coding", "api").select("studio/team/pro");
  expect(coding().value).toBe("api");
  expect(model("coding", "api").value).toBe("studio/team/pro");
  expect(model("analysis", "api").value).toBe("studio/team/fast");
  coding().select("codex");
  expect(model("coding", "codex").value).toBe("");
  expect(analysis().value).toBe("api");
});

it("之前的编码渠道不再提供所选模型时，同名渠道或相同模型末段都不能代替", () => {
  model("coding", "api").select("studio/team/pro");
  const channels = [
    { ...presetDraft(""), id: "other", models: ["team/pro"] },
    { ...presetDraft(""), id: "studio", models: ["pro"] },
  ];
  const choice = () => renderChoice(() => useWorkLoopModel("coding", "api", value => hasApiModel(channels, value)));
  expect(choice()).toMatchObject({ value: "", warning: expect.stringContaining("模型") });
  channels[1]!.models.push("team/pro");
  expect(choice().value).toBe("studio/team/pro");
});

it("来源下架或模型失效都要求重新选择，不切回其他来源", () => {
  storage.set("hcode.gworkloop.analysisSource", "missing");
  storage.set("hcode.gworkloop.codingSource", "missing");
  storage.set("hcode.gworkloop.analysisClaude", "removed");
  expect(coding()).toMatchObject({ value: "", warning: expect.stringContaining("来源") });
  expect(analysis()).toMatchObject({ value: "", warning: expect.stringContaining("来源") });
  expect(model("analysis", "claude")).toMatchObject({ value: "", warning: expect.stringContaining("模型") });
  expect(storage.get("hcode.gworkloop.analysisClaude")).toBe("removed");
});
