import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConversationWorkspace } from "../conversationWorkspace.js";
import { AppStore } from "../appStore.js";
import { buildProjects } from "../projects.js";
import type { SessionSummary } from "../../shared/types.js";

const temporaryDirectories: string[] = [];
async function createDataDirectory() {
  const directory = await mkdtemp(join(tmpdir(), "hcode-conversation-"));
  temporaryDirectories.push(directory);
  return directory;
}
afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("非项目对话工作目录", () => {
  it("重复打开和重启使用相同目录，保留对话产生的文件", async () => {
    const dataDirectory = await createDataDirectory();
    const workspace = new ConversationWorkspace(dataDirectory);
    expect(await workspace.ensure()).toBe(workspace.path);
    await writeFile(join(workspace.path, "notes.txt"), "saved");
    expect(await new ConversationWorkspace(dataDirectory).ensure()).toBe(workspace.path);
    expect((await stat(join(workspace.path, "notes.txt"))).isFile()).toBe(true);
  });

  it("目录路径被文件占用时返回错误，不用其他项目目录兜底", async () => {
    const dataDirectory = await createDataDirectory();
    const workspace = new ConversationWorkspace(dataDirectory);
    await workspace.ensure();
    await rm(workspace.path, { recursive: true });
    await writeFile(workspace.path, "occupied");
    await expect(workspace.ensure()).rejects.toThrow();
  });

  it("各 CLI 的非项目会话归入对话，重启可恢复且不写入手动项目", async () => {
    const dataDirectory = await createDataDirectory();
    const workspace = new ConversationWorkspace(dataDirectory);
    await workspace.ensure();
    const store = new AppStore(dataDirectory);
    store.updateProjects((preferences) => ({ ...preferences, manual: ["/user/project"], ordered: true }));
    const sessions: SessionSummary[] = ["claude", "codex", "agy"].map((agent, index) => ({
      id: `session-${agent}`, agent: agent as SessionSummary["agent"], projectPath: workspace.path,
      title: "对话", createdAt: 1, updatedAt: index + 2,
    }));
    const projects = buildProjects(sessions, new AppStore(dataDirectory), workspace.path);
    expect(projects.filter((project) => project.purpose !== "conversation").map((project) => project.path)).toEqual(["/user/project"]);
    expect(projects.find((project) => project.purpose === "conversation")).toMatchObject({
      path: workspace.path, name: "对话", sessionCount: 3, lastActiveAt: 4, exists: true,
    });
    expect(new AppStore(dataDirectory).projects.manual).toEqual(["/user/project"]);
  });
});

it("最近会话按最后活动跨工作区取十条，同时保留各项目完整的会话数量", async () => {
  const directory = await createDataDirectory();
  const workspace = new ConversationWorkspace(directory);
  const store = new AppStore(directory);
  const projectPath = join(directory, "project");
  const pinnedPath = join(directory, "pinned");
  store.updateProjects((preferences) => ({
    ...preferences, manual: [pinnedPath, projectPath], pinned: [pinnedPath], ordered: true,
  }));
  const history: SessionSummary[] = Array.from({ length: 12 }, (_, index) => ({
    id: String(index), agent: "codex", projectPath, title: `会话 ${index}`, createdAt: 0, updatedAt: index + 1,
  }));
  const nonProject = { ...history[0]!, agent: "agy" as const, projectPath: workspace.path, updatedAt: 13 };
  const pinned = { ...history[0]!, agent: "claude" as const, projectPath: pinnedPath };
  const outside = { ...history[0]!, projectPath: join(directory, "removed"), updatedAt: 20 };

  const projects = buildProjects([...history, nonProject, pinned, outside], store, workspace.path);
  expect(projects.map((project) => project.path)).toEqual([pinnedPath, projectPath, workspace.path]);
  expect(projects.flatMap((project) => project.recentSessions ?? [])).toEqual([
    ...history.slice(3).reverse(), nonProject,
  ]);
  expect(projects.find((project) => project.path === projectPath)?.sessionCount).toBe(history.length);
});

it("带嵌套子会话的主会话在最近列表中只占一条名额，并按子会话最新活动时间排序与计数", async () => {
  const directory = await createDataDirectory();
  const workspace = new ConversationWorkspace(directory);
  const store = new AppStore(directory);
  const projectPath = join(directory, "project");
  store.updateProjects((preferences) => ({ ...preferences, manual: [projectPath], ordered: true }));

  const child: SessionSummary = {
    id: "child-1", agent: "claude", projectPath, title: "子会话", createdAt: 1, updatedAt: 50, invocationStatus: "running",
  };
  const parent: SessionSummary = {
    id: "parent-1", agent: "agy", projectPath, title: "主会话", createdAt: 1, updatedAt: 10, childSessions: [child],
  };
  const newerOther: SessionSummary = {
    id: "other-1", agent: "codex", projectPath, title: "普通会话", createdAt: 1, updatedAt: 30,
  };

  const projects = buildProjects([newerOther, parent], store, workspace.path);
  const project = projects.find((item) => item.path === projectPath);
  expect(project?.sessionCount).toBe(3);
  expect(project?.lastActiveAt).toBe(50);
  expect(project?.recentSessions?.map((item) => item.id)).toEqual(["parent-1", "other-1"]);
  expect(project?.recentSessions?.[0]?.childSessions).toEqual([child]);
});
