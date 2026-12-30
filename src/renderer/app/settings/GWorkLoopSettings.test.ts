// 渲染真实授权表单。只替换授权状态和桌面桥接，不启动 CLI、不读取本机渠道。
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { GWorkLoopInference } from "./GWorkLoopInference";
import { GWorkLoopInvestigation } from "./GWorkLoopInvestigation";

vi.mock("../bridge", () => ({ hcode: { platform: "darwin", invoke: vi.fn() } }));
vi.mock("../store/appStore", () => ({
  useAppStore: (select: (state: object) => unknown) => select({ models: {}, modelsLoading: {}, modelErrors: {} }),
}));
vi.mock("./LocalGrant", async original => ({
  ...await original<typeof import("./LocalGrant")>(),
  useLocalGrant: () => ({ view: { enabled: false }, pending: false }),
}));

afterEach(() => vi.unstubAllGlobals());

it("轻量 agy 旧偏好失效并常驻解释，编码仍可选择 agy 和 API", () => {
  vi.stubGlobal("localStorage", { getItem: (key: string) => key.endsWith("Source") ? "agy" : null });
  const analysis = renderToStaticMarkup(createElement(GWorkLoopInference));
  const coding = renderToStaticMarkup(createElement(GWorkLoopInvestigation));
  expect(analysis).toMatch(/<option(?=[^>]*disabled)(?=[^>]*value="agy")/);
  expect(analysis).toContain("原生会话文件");
  expect(analysis).toContain("来源不可用");
  expect(analysis).not.toContain("启用轻量分析");
  expect(coding).toMatch(/<option(?![^>]*disabled)(?=[^>]*selected)(?=[^>]*value="agy")/);
  expect(coding).toContain('value="api">自定义 API');
});

it("编码 API 在渠道尚未读取时说明数据去向和审批范围，避免用旧偏好直接启用", () => {
  vi.stubGlobal("localStorage", { getItem: (key: string) => key.endsWith("Source") ? "api" : "studio/team/model" });
  const coding = renderToStaticMarkup(createElement(GWorkLoopInvestigation));
  expect(coding).toContain("正在读取渠道");
  expect(coding).toContain("所选 API 渠道");
  expect(coding).toContain("逐次审批");
  expect(coding).toMatch(/<button[^>]*disabled[^>]*>启用排查会话/);
  expect(coding).not.toContain("studio/team/model");
});
