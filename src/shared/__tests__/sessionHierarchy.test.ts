import { describe, expect, it } from "vitest";
import {
  flattenSessionHierarchy,
  groupChildSessions,
  matchSessionWithChildren,
  sessionActivityTime,
  type SessionParentLink,
} from "../sessionHierarchy.js";
import type { SessionSummary } from "../types.js";

function session(
  id: string,
  updatedAt: number,
  agent: SessionSummary["agent"] = "claude",
  title = id,
): SessionSummary {
  return { id, agent, projectPath: "/project", title, createdAt: 1, updatedAt };
}

describe("侧边栏会话父子归组", () => {
  it("将跨 AI 委派子会话挂到主会话下，按活跃时间排序并保留调用状态", () => {
    const parent = session("parent", 100, "agy", "排查视频分析");
    const childOld = session("child-1", 120, "claude", "土豆浪浪视频分析");
    const childNew = session("child-2", 250, "codex", "浮引视频分析");
    const other = session("other", 200, "claude", "其他独立会话");
    const links: SessionParentLink[] = [
      { childAgent: "claude", childSessionId: "child-1", parentAgent: "agy", parentSessionId: "parent", status: "succeeded", updatedAt: 120 },
      { childAgent: "codex", childSessionId: "child-2", parentAgent: "agy", parentSessionId: "parent", status: "running", updatedAt: 250 },
    ];

    const grouped = groupChildSessions([childNew, other, childOld, parent], links);
    expect(grouped.map((item) => item.id)).toEqual(["parent", "other"]);
    expect(grouped[0]?.childSessions?.map((item) => [item.id, item.invocationStatus])).toEqual([
      ["child-2", "running"],
      ["child-1", "succeeded"],
    ]);
    expect(sessionActivityTime(grouped[0]!)).toBe(250);
  });

  it("找不到主会话的孤儿子会话保留在顶层，同一子会话多次续接取最新状态", () => {
    const parent = session("parent", 50, "agy");
    const child = session("child", 80, "claude");
    const orphan = session("orphan", 90, "codex");
    const links: SessionParentLink[] = [
      { childAgent: "claude", childSessionId: "child", parentAgent: "agy", parentSessionId: "parent", status: "running", updatedAt: 60 },
      { childAgent: "claude", childSessionId: "child", parentAgent: "agy", parentSessionId: "parent", status: "succeeded", updatedAt: 80 },
      { childAgent: "codex", childSessionId: "orphan", parentAgent: "agy", parentSessionId: "deleted-parent", status: "succeeded", updatedAt: 90 },
    ];

    const grouped = groupChildSessions([orphan, child, parent], links);
    expect(grouped.map((item) => item.id)).toEqual(["orphan", "parent"]);
    expect(grouped[1]?.childSessions?.[0]?.invocationStatus).toBe("succeeded");
  });

  it("异常成环时不吞掉会话，多层链式关联收拢到根主会话", () => {
    const root = session("root", 10, "agy");
    const mid = session("mid", 20, "claude");
    const leaf = session("leaf", 30, "codex");
    const cycleA = session("a", 40, "claude");
    const cycleB = session("b", 50, "codex");
    const links: SessionParentLink[] = [
      { childAgent: "claude", childSessionId: "mid", parentAgent: "agy", parentSessionId: "root", updatedAt: 20 },
      { childAgent: "codex", childSessionId: "leaf", parentAgent: "claude", parentSessionId: "mid", updatedAt: 30 },
      { childAgent: "claude", childSessionId: "a", parentAgent: "codex", parentSessionId: "b", updatedAt: 40 },
      { childAgent: "codex", childSessionId: "b", parentAgent: "claude", parentSessionId: "a", updatedAt: 50 },
    ];

    const grouped = groupChildSessions([cycleB, cycleA, leaf, mid, root], links);
    expect(grouped.map((item) => item.id)).toEqual(["b", "a", "root"]);
    expect(grouped[2]?.childSessions?.map((item) => item.id)).toEqual(["leaf", "mid"]);
    expect(flattenSessionHierarchy(grouped)).toHaveLength(5);
  });

  it("搜索仅命中子会话时保留主会话并提示自动展开命中项", () => {
    const parent: SessionSummary = {
      ...session("parent", 100, "agy", "顶部导航重构"),
      childSessions: [
        session("child-1", 120, "claude", "土豆浪浪视频分析"),
        session("child-2", 110, "codex", "样式检查"),
      ],
    };

    const childOnly = matchSessionWithChildren(parent, "视频", (item) => item.title);
    expect(childOnly.matched).toBe(true);
    expect(childOnly.matchedChild).toBe(true);
    expect(childOnly.visibleChildren.map((item) => item.id)).toEqual(["child-1"]);

    const selfOnly = matchSessionWithChildren(parent, "导航", (item) => item.title);
    expect(selfOnly.matched).toBe(true);
    expect(selfOnly.matchedChild).toBe(false);
    expect(selfOnly.visibleChildren.map((item) => item.id)).toEqual(["child-1", "child-2"]);

    const miss = matchSessionWithChildren(parent, "不存在", (item) => item.title);
    expect(miss.matched).toBe(false);
  });
});
