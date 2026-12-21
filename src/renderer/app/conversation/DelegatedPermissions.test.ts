// 在主会话入口验证委派审批归属与展开前的操作边界，独立校验子任务计划不提供切权选项。
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { PermissionRequestEvent } from "@hcode/shared/types";
import { DelegatedPermissions } from "./DelegatedPermissions";
import { PermissionCard } from "./PermissionCard";

const source = { agent: "claude", projectPath: "/project", sessionKey: "main", resumeSessionId: "native" } as const;
const request: PermissionRequestEvent = {
  sessionKey: "worker", interactionId: "approval", toolUseId: "tool", toolName: "Bash",
  input: { command: "pnpm test" }, canAllowForSession: true, delegation: { agent: "agy", source },
};

it("当前或恢复的主会话只显示自己的委派审批，展开前不挂载会自动聚焦的按钮", () => {
  const permissions = {
    approval: request,
    ordinary: { ...request, interactionId: "ordinary", sessionKey: "main", delegation: undefined, toolName: "Write" },
  };
  const render = (identity: Parameters<typeof DelegatedPermissions>[0]["source"]) =>
    renderToStaticMarkup(createElement(DelegatedPermissions, { source: identity, permissions }));
  const html = render(source);
  expect(html).toContain("Antigravity 请求审批 · Bash");
  expect(html).not.toContain("<button");
  expect(html).not.toContain("Write");
  expect(render({ ...source, sessionKey: "new", sessionId: "native" })).toBe(html);
  expect(render({ ...source, sessionKey: "other" })).toBe("");
  expect(render({ ...source, projectPath: "/other" })).toBe("");
  expect(render({ ...source, agent: "codex" })).toBe("");
  expect(renderToStaticMarkup(createElement(DelegatedPermissions, { source, permissions: {} }))).toBe("");
});

it("子 AI 的计划只能按当前权限审批，主会话原有模式选项不受影响", () => {
  const plan = { ...request, toolName: "ExitPlanMode", input: {} };
  const render = (event: PermissionRequestEvent) => renderToStaticMarkup(createElement(PermissionCard, { request: event, workspacePath: source.projectPath }));
  const child = render(plan);
  expect(child).toContain("按当前权限执行");
  expect(child).not.toContain("自动接受编辑");
  expect(child).not.toContain("逐条审批");
  expect(render({ ...plan, delegation: undefined })).toContain("批准并自动接受编辑");
});
