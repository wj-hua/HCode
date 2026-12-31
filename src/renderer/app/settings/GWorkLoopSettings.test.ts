// 渲染真实授权表单。替换授权状态和模型目录，不启动 CLI、不读取本机渠道。
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { GWorkLoopSettings } from "./GWorkLoopSettings";
import { GWorkLoopInference } from "./GWorkLoopInference";
import { GWorkLoopInvestigation } from "./GWorkLoopInvestigation";

vi.mock("../bridge", () => ({ hcode: { platform: "darwin", invoke: vi.fn() } }));
vi.mock("@/i18n/IntlProvider.js", () => ({ useZCodeIntl: () => ({ intl: { formatMessage: () => "强度" } }) }));
vi.mock("../store/appStore", () => ({
  useAppStore: (select: (state: object) => unknown) => select({
    models: { codex: [
      { value: "supported", label: "可调节", efforts: ["low", "high", "persistent", "--help"] },
      { value: "plain", label: "普通模型" },
    ] }, modelsLoading: {}, modelErrors: {},
  }),
}));
vi.mock("./LocalGrant", async original => ({
  ...await original<typeof import("./LocalGrant")>(),
  useLocalGrant: () => ({ view: { enabled: false }, pending: false }),
}));

afterEach(() => vi.unstubAllGlobals());

it("HCode CLI 设置面向本机调用方，不把某一个客户端当作请求来源", () => {
  vi.stubGlobal("localStorage", { getItem: () => null });
  const settings = renderToStaticMarkup(createElement(GWorkLoopSettings));
  expect(settings).toContain("HCode CLI");
  expect(settings).toContain("能力配置");
  expect(settings).toContain("重启后自动恢复");
  expect(settings).toContain("修复权限仅本次有效");
  expect(settings).toContain("调用指南");
  for (const command of ["status", "inference run", "investigation status", "investigation send", "investigation get", "projects list", "investigation open"]) {
    expect(settings).toContain(`hcode ${command} --json`);
  }
  expect(settings).toContain("查询不消耗模型额度");
  expect(settings).toContain("执行 send 会创建会话并消耗额度");
  expect(settings).toContain("diagnose_first");
  expect(settings).toContain("调用方指定项目目录");
  expect(settings).not.toContain("GWorkLoop");
});

it("显示两个独立的推理强度选择器，按模型展示档位并排除不安全的参数", () => {
  vi.stubGlobal("localStorage", { getItem: (key: string) => key.endsWith("Source") || key.includes(".effort.") ? null : "supported" });
  const analysis = renderToStaticMarkup(createElement(GWorkLoopInference));
  const coding = renderToStaticMarkup(createElement(GWorkLoopInvestigation));
  expect(analysis).toContain("轻量分析推理强度");
  expect(coding).toContain("编码推理强度");
  expect(analysis).toMatch(/<option(?=[^>]*selected)(?=[^>]*value="low")/);
  expect(coding).toMatch(/<option(?=[^>]*selected)(?=[^>]*value="high")/);
  expect(coding).toContain('value="persistent"');
  expect(analysis).not.toContain("--help");
});

it("无档位模型仍可启用，已下线的手选档位则必须重新确认", () => {
  const settings = new Map([["hcode.gworkloop.codingModel", "plain"]]);
  vi.stubGlobal("localStorage", { getItem: (key: string) => settings.get(key) ?? null });
  const plain = renderToStaticMarkup(createElement(GWorkLoopInvestigation));
  expect(plain).toMatch(/<select(?=[^>]* disabled=)(?=[^>]*编码推理强度)/);
  expect(plain).toMatch(/<button(?![^>]* disabled=)[^>]*>启用排查会话/);
  settings.set("hcode.gworkloop.codingModel.effort.plain", "medium");
  const missing = renderToStaticMarkup(createElement(GWorkLoopInvestigation));
  expect(missing).toContain("推理强度不可用");
  expect(missing).toMatch(/<button[^>]* disabled=[^>]*>启用排查会话/);
});

it("轻量 agy 旧偏好失效并常驻解释，编码仍可选择 agy 和 API", () => {
  vi.stubGlobal("localStorage", { getItem: (key: string) => key.endsWith("Source") ? "agy" : null });
  const analysis = renderToStaticMarkup(createElement(GWorkLoopInference));
  const coding = renderToStaticMarkup(createElement(GWorkLoopInvestigation));
  expect(analysis).toMatch(/<option(?=[^>]* disabled=)(?=[^>]*value="agy")/);
  expect(analysis).toContain("原生会话文件");
  expect(analysis).toContain("来源不可用");
  expect(analysis).not.toContain("启用轻量分析");
  expect(coding).toMatch(/<option(?![^>]* disabled=)(?=[^>]*selected)(?=[^>]*value="agy")/);
  expect(coding).toContain('value="api">自定义 API');
});

it("编码 API 在渠道尚未读取时说明数据去向和审批范围，避免用旧偏好直接启用", () => {
  vi.stubGlobal("localStorage", { getItem: (key: string) => key.endsWith("Source") ? "api" : "studio/team/model" });
  const coding = renderToStaticMarkup(createElement(GWorkLoopInvestigation));
  expect(coding).toContain("正在读取渠道");
  expect(coding).toContain("所选 API 渠道");
  expect(coding).toContain("逐次审批");
  expect(coding).toMatch(/<button[^>]* disabled=[^>]*>启用排查会话/);
  expect(coding).not.toContain("studio/team/model");
});
