// 侧边栏会话父子归组（跨 AI 委派子会话收折到主会话下）：纯数据投影，不改写原始会话文件。
import type { AgentInvocation } from "./agentInvocation.js";
import type { AgentKind, SessionSummary } from "./types.js";

export type InvocationSummaryStatus = AgentInvocation["status"];

/** 由宿主调用记录投影出的父子会话关联。 */
export interface SessionParentLink {
  childAgent: AgentKind;
  childSessionId: string;
  parentAgent: AgentKind;
  parentSessionId: string;
  status?: InvocationSummaryStatus;
  updatedAt?: number;
}

function sessionIdentity(agent: AgentKind, id: string): string {
  return `${agent}:${id}`;
}

/** 会话综合活跃时间：取主会话与已归属子会话中最新的一次活动时间，用于列表排序。 */
export function sessionActivityTime(session: SessionSummary): number {
  const children = session.childSessions;
  if (!children?.length) return session.updatedAt;
  let latest = session.updatedAt;
  for (const child of children) {
    if (child.updatedAt > latest) latest = child.updatedAt;
  }
  return latest;
}

/** 展平顶层会话与其嵌套子会话，供快速切换、深链定位和去重检查复用。 */
export function flattenSessionHierarchy(sessions: readonly SessionSummary[]): SessionSummary[] {
  return sessions.flatMap((session) =>
    session.childSessions?.length ? [session, ...session.childSessions] : [session],
  );
}

/**
 * 将跨 AI 委派产生的子会话挂到对应主会话的 childSessions 下，孤儿记录保留在顶层。
 * 同一子会话多条续接记录只取最新一条；出现异常链式关联时收拢到根主会话并防环。
 */
export function groupChildSessions(
  sessions: readonly SessionSummary[],
  links: readonly SessionParentLink[],
): SessionSummary[] {
  if (!sessions.length || !links.length) return [...sessions];

  const byKey = new Map<string, SessionSummary>();
  for (const session of sessions) {
    byKey.set(sessionIdentity(session.agent, session.id), session);
  }

  // 每个子会话保留最新一条有效关联，避免重复挂载。
  const linkByChild = new Map<string, SessionParentLink>();
  for (const link of links) {
    const childKey = sessionIdentity(link.childAgent, link.childSessionId);
    const parentKey = sessionIdentity(link.parentAgent, link.parentSessionId);
    if (childKey === parentKey || !byKey.has(childKey) || !byKey.has(parentKey)) continue;
    const existing = linkByChild.get(childKey);
    if (!existing || (link.updatedAt ?? 0) >= (existing.updatedAt ?? 0)) {
      linkByChild.set(childKey, link);
    }
  }
  if (!linkByChild.size) return [...sessions];

  // 向上追到根主会话；检测到环时放弃归属，保留为顶层会话以免丢失入口。
  const rootParentOf = (childKey: string): string | null => {
    const visited = new Set<string>([childKey]);
    let current = childKey;
    while (true) {
      const link = linkByChild.get(current);
      if (!link) return current === childKey ? null : current;
      const next = sessionIdentity(link.parentAgent, link.parentSessionId);
      if (visited.has(next)) return null;
      visited.add(next);
      current = next;
    }
  };

  const childrenByRoot = new Map<string, SessionSummary[]>();
  const attachedChildren = new Set<string>();

  for (const [childKey, link] of linkByChild) {
    const rootKey = rootParentOf(childKey);
    if (!rootKey) continue;
    const child = byKey.get(childKey);
    if (!child) continue;
    attachedChildren.add(childKey);
    const entry: SessionSummary = link.status
      ? { ...child, invocationStatus: link.status }
      : { ...child };
    const list = childrenByRoot.get(rootKey);
    if (list) list.push(entry);
    else childrenByRoot.set(rootKey, [entry]);
  }

  if (!attachedChildren.size) return [...sessions];

  const grouped: SessionSummary[] = [];
  for (const session of sessions) {
    const key = sessionIdentity(session.agent, session.id);
    if (attachedChildren.has(key)) continue;
    const children = childrenByRoot.get(key);
    if (!children?.length) {
      grouped.push(session);
      continue;
    }
    const sortedChildren = [...children].sort((left, right) => right.updatedAt - left.updatedAt);
    grouped.push({ ...session, childSessions: sortedChildren });
  }

  return grouped.sort((left, right) => sessionActivityTime(right) - sessionActivityTime(left));
}

/** 搜索同时匹配主会话和子会话，子会话命中时用于自动展开对应主会话。 */
export function matchSessionWithChildren(
  session: SessionSummary,
  query: string,
  titleOf: (target: SessionSummary) => string,
  extraText?: string,
): { matched: boolean; matchedChild: boolean; visibleChildren: SessionSummary[] } {
  const children = session.childSessions ?? [];
  if (!query) {
    return { matched: true, matchedChild: false, visibleChildren: children };
  }
  const normalized = query.toLowerCase();
  const extraMatches = Boolean(extraText && extraText.toLowerCase().includes(normalized));
  const selfMatches = extraMatches || titleOf(session).toLowerCase().includes(normalized);
  const matchingChildren = children.filter((child) => titleOf(child).toLowerCase().includes(normalized));
  if (matchingChildren.length) {
    return {
      matched: true,
      matchedChild: true,
      visibleChildren: selfMatches ? children : matchingChildren,
    };
  }
  return { matched: selfMatches, matchedChild: false, visibleChildren: children };
}
