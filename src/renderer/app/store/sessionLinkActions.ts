// 通知深链与外部应用深链（hcode://open-session）：参数校验与会话定位。
// 远程网页参数来自 URL 查询串，本机外部请求来自主进程队列；项目权限仍由主进程 policy 裁决。
import { AGENTS } from "@hcode/shared/agents";
import type { ExternalSessionRequest } from "@hcode/shared/externalLinks";
import { flattenSessionHierarchy } from "@hcode/shared/sessionHierarchy";
import type { AgentKind, SessionSummary } from "@hcode/shared/types";
import { hcode } from "../bridge";
import type { AppState } from "./appStore";

/** 与 GTools 转发器生成的链接参数一致，改名需两端同步。 */
const PARAMS = { agent: "agent", session: "session", project: "project" } as const;

export interface SessionLink {
  agent: AgentKind;
  sessionId: string;
  projectPath: string;
}

type SessionLinkState = Pick<AppState, "openSession" | "toggleProject">;
type ExternalSessionState = Pick<AppState, "openSession" | "toggleProject" | "projects">;

export function parseSessionLink(search: string): SessionLink | null {
  const params = new URLSearchParams(search);
  const agent = params.get(PARAMS.agent);
  const sessionId = params.get(PARAMS.session);
  const projectPath = params.get(PARAMS.project);
  if (!agent || !sessionId || !projectPath || !Object.hasOwn(AGENTS, agent)) return null;
  return { agent: agent as AgentKind, sessionId, projectPath };
}

/** 读取后立即从地址栏移除参数：刷新页面或切到其他会话后，不会再被拉回通知对应的会话。 */
export function takeSessionLink(): SessionLink | null {
  const url = new URL(window.location.href);
  const link = parseSessionLink(url.search);
  for (const name of Object.values(PARAMS)) url.searchParams.delete(name);
  if (url.href !== window.location.href) window.history.replaceState(window.history.state, "", url);
  return link;
}

/**
 * 在项目会话列表里按 CLI 与会话 id 找到摘要后打开；历史由 openSession 继续加载，不阻塞首屏。
 * 会话已删除或项目已移出远程范围时抛出错误，由调用方提示并停在默认页面。
 */
export async function openSessionLink(get: () => SessionLinkState, link: SessionLink): Promise<void> {
  const sessions = await hcode.invoke("sessions:list", link.projectPath);
  const summary = flattenSessionHierarchy(sessions).find(session => session.id === link.sessionId && session.agent === link.agent);
  if (!summary) throw new Error("通知对应的会话不存在或已删除");
  get().toggleProject(link.projectPath, true);
  void get().openSession(summary);
}

/**
 * 打开外部应用通过 hcode://open-session 发来的会话跳转请求：
 * 优先按 (agent, sessionId) 从索引解析完整摘要；索引未命中时（如已归档 Codex 会话）
 * 在具备足够定位信息的前提下退回到直接按引用加载，不污染侧栏项目列表。
 */
export async function openExternalSessionRequest(
  get: () => ExternalSessionState,
  request: ExternalSessionRequest,
): Promise<void> {
  const resolved = await hcode.invoke("sessions:resolve", request.agent, request.sessionId);
  const summary = resolved ?? fallbackExternalSummary(request);
  if (!summary) throw new Error("目标会话不存在或已删除");
  if (summary.projectPath && get().projects.some(project => project.path === summary.projectPath)) {
    get().toggleProject(summary.projectPath, true);
  }
  await get().openSession(summary);
}

function fallbackExternalSummary(request: ExternalSessionRequest): SessionSummary | null {
  if (request.agent !== "codex" && !request.projectPath) return null;
  const now = Date.now();
  return {
    id: request.sessionId,
    agent: request.agent,
    projectPath: request.projectPath ?? "",
    title: request.title || request.sessionId,
    createdAt: now,
    updatedAt: now,
  };
}
