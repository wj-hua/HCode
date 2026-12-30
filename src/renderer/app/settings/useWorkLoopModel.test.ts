// 本机偏好只依赖浏览器存储。用独立渲染模拟切换来源和重新进入设置，避免触发真实模型目录。
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CODING_SOURCES, INFERENCE_SOURCES, type WorkLoopCodingSource } from "@hcode/shared/inference";
import { hasApiModel } from "./ApiModelOptions";
import { presetDraft } from "./apiModelDraft";
import { useWorkLoopModel, useWorkLoopSource, type WorkLoopTask } from "./useWorkLoopModel";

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
