// 通知深链：参数校验与会话定位；主进程会话列表位于外部边界。
import { beforeEach, expect, it, vi } from "vitest";
import type { SessionSummary } from "@hcode/shared/types";
const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("../bridge", () => ({ hcode: { invoke } }));
import { openExternalSessionRequest, openSessionLink, parseSessionLink } from "./sessionLinkActions";

const summary = (id: string, agent: SessionSummary["agent"], projectPath = "/work/HCode") => ({
  id,
  agent,
  projectPath,
  title: id,
  createdAt: 1,
  updatedAt: 1,
});
const state = {
  openSession: vi.fn(async () => {}),
  toggleProject: vi.fn(),
  projects: [{ path: "/work/HCode", name: "HCode", lastActiveAt: 1, sessionCount: 1, pinned: false, exists: true }],
};

beforeEach(() => vi.clearAllMocks());

it("解析通知链接，缺字段或未知 CLI 时忽略", () => {
  const project = encodeURIComponent("/Users/me/项目 A");
  expect(parseSessionLink(`?agent=codex&session=abc&project=${project}`)).toEqual({ agent: "codex", sessionId: "abc", projectPath: "/Users/me/项目 A" });
  expect(parseSessionLink("?agent=codex&session=abc")).toBeNull();
  expect(parseSessionLink("?agent=toString&session=abc&project=/p")).toBeNull();
  expect(parseSessionLink("")).toBeNull();
});

it("按 CLI 与会话 id 打开项目内的会话并展开该项目", async () => {
  invoke.mockResolvedValue([summary("abc", "claude"), summary("abc", "codex")]);
  await openSessionLink(() => state, { agent: "codex", sessionId: "abc", projectPath: "/work/HCode" });
  expect(invoke).toHaveBeenCalledWith("sessions:list", "/work/HCode");
  expect(state.toggleProject).toHaveBeenCalledWith("/work/HCode", true);
  expect(state.openSession).toHaveBeenCalledWith(summary("abc", "codex"));
});

it("通知深链命中嵌套在主会话下的子会话时也能准确打开", async () => {
  const child = summary("child-1", "claude");
  invoke.mockResolvedValue([{ ...summary("parent-1", "agy"), childSessions: [child] }]);
  await openSessionLink(() => state, { agent: "claude", sessionId: "child-1", projectPath: "/work/HCode" });
  expect(state.toggleProject).toHaveBeenCalledWith("/work/HCode", true);
  expect(state.openSession).toHaveBeenCalledWith(child);
});

it("会话已不存在时抛出明确错误，不打开任何会话", async () => {
  invoke.mockResolvedValue([summary("other", "codex")]);
  await expect(openSessionLink(() => state, { agent: "codex", sessionId: "abc", projectPath: "/work/HCode" })).rejects.toThrow("不存在");
  expect(state.openSession).not.toHaveBeenCalled();
});

it("外部会话跳转命中索引时展开已有项目并打开会话，未登记临时目录不强行展开侧栏", async () => {
  invoke.mockResolvedValueOnce(summary("abc", "codex", "/work/HCode"));
  await openExternalSessionRequest(() => state, { agent: "codex", sessionId: "abc" });
  expect(invoke).toHaveBeenCalledWith("sessions:resolve", "codex", "abc");
  expect(state.toggleProject).toHaveBeenCalledWith("/work/HCode", true);
  expect(state.openSession).toHaveBeenCalledWith(summary("abc", "codex", "/work/HCode"));

  vi.clearAllMocks();
  invoke.mockResolvedValueOnce(summary("projless", "codex", "/Users/me/Documents/Codex/2026-07-14/ni"));
  await openExternalSessionRequest(() => state, { agent: "codex", sessionId: "projless" });
  expect(state.toggleProject).not.toHaveBeenCalled();
  expect(state.openSession).toHaveBeenCalledWith(summary("projless", "codex", "/Users/me/Documents/Codex/2026-07-14/ni"));
});

it("外部会话跳转在索引未命中时对 Codex（如已归档）允许回退加载，缺少定位信息时报错", async () => {
  invoke.mockResolvedValueOnce(null);
  await openExternalSessionRequest(() => state, { agent: "codex", sessionId: "archived-1", title: "归档会话" });
  expect(state.openSession).toHaveBeenCalledWith(expect.objectContaining({
    agent: "codex",
    id: "archived-1",
    projectPath: "",
    title: "归档会话",
  }));

  vi.clearAllMocks();
  invoke.mockResolvedValueOnce(null);
  await expect(openExternalSessionRequest(() => state, { agent: "claude", sessionId: "missing" })).rejects.toThrow("不存在");
  expect(state.openSession).not.toHaveBeenCalled();
});
