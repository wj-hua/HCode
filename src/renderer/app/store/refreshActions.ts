// 手动刷新和外部会话同步保留已有内容；请求身份避免关闭/重开后的迟到响应覆盖新视图。
import type { AppState, Conversation } from "./appStore";
import { hcode, remoteBridge } from "../bridge";
import { toast } from "@/components/ui/toast.js";

type SetState = (update: Partial<AppState>) => void;
type PatchConversation = (id: string, update: Partial<Conversation>) => void;
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

/** 强制重新建立 CLI 索引，再更新已展开的列表；失败保留当前列表。 */
export async function refreshSessionList(get: () => AppState, set: SetState): Promise<void> {
  if (get().sessionListRefreshing) return;
  set({ sessionListRefreshing: true });
  try {
    const projects = await hcode.invoke("projects:list", true);
    set({ projects });
    await Promise.all(projects.filter(project => get().expanded[project.path]).map(project => get().loadSessions(project.path)));
  } catch (error) {
    toast(`刷新会话列表失败：${messageOf(error)}`, { variant: "warning" });
  } finally { set({ sessionListRefreshing: false }); }
}

/** 只重读已打开且由外部写入的历史。读取中的通知合并成一次补读，由当前请求收尾时触发。 */
export function createCodexHistorySync(get: () => AppState) {
  const pending = new Set<string>();
  function flush(viewId: string) {
    if (!pending.has(viewId)) return;
    const view = get().conversations[viewId];
    if (view?.loading || view?.refreshing) return;
    pending.delete(viewId);
    if (!view || view.agent !== "codex" || !view.sessionId || view.deferredLoad || view.sessionKey || view.runState !== "idle") return;
    void get().refreshConversation(viewId);
  }
  function changed(threadIds: ReadonlySet<string>) {
    for (const view of Object.values(get().conversations)) {
      if (view.agent !== "codex" || !view.sessionId || !threadIds.has(view.sessionId)) continue;
      pending.add(view.viewId);
      flush(view.viewId);
    }
  }
  return { changed, flush };
}

/** 活跃远程会话由快照协调器处理序号；历史只重读已加载范围，保留期间到达的增量。 */
export async function refreshConversation(viewId: string, get: () => AppState, patch: PatchConversation): Promise<void> {
  const initial = get().conversations[viewId];
  if (!initial || initial.loading || initial.refreshing || initial.earlierRowsLoading || (!initial.sessionId && !initial.sessionKey)) return;
  const token = Symbol("conversation-refresh");
  const current = () => get().conversations[viewId]?.refreshRequest === token;
  // 读盘期间可能已从历史切换为本地续聊，不能再把旧快照或错误写入新的运行态。
  const sameHistory = () => {
    const latest = get().conversations[viewId];
    if (!latest || latest.refreshRequest !== token || latest.sessionKey !== initial.sessionKey) return false;
    if (initial.sessionKey) return true;
    return latest.sessionId === initial.sessionId && latest.runState === initial.runState;
  };
  patch(viewId, { refreshing: true, refreshError: undefined, refreshRequest: token });
  try {
    if (remoteBridge && initial.sessionKey) {
      await remoteBridge.refreshSession(initial.sessionKey);
    } else {
      if (!initial.sessionId) throw new Error("会话尚未保存，请稍后刷新");
      const ref = { agent: initial.agent, id: initial.sessionId, projectPath: initial.projectPath };
      const result = remoteBridge ? await remoteBridge.refreshHistory(ref, initial.rows[0]?.rowId) : await hcode.invoke("sessions:load", ref);
      if (!sameHistory()) return;
      const before = new Map(initial.rows.map(row => [row.rowId, row]));
      const rows = new Map(result.rows.map(row => [row.rowId, row]));
      const latest = get().conversations[viewId]!;
      for (const row of latest.rows) if (before.get(row.rowId) !== row) rows.set(row.rowId, row);
      const title = latest.title === initial.title && initial.agent === "codex" ? result.summary?.title : undefined;
      patch(viewId, {
        ...(title ? { title } : {}),
        loadError: undefined,
        usage: latest.usage !== initial.usage ? latest.usage : result.usage ?? initial.usage,
        rows: [...rows.values()].sort((left, right) => left.rowId - right.rowId),
        earlierRows: result.earlierRows,
      });
    }
  } catch (error) {
    if (sameHistory()) patch(viewId, { refreshError: messageOf(error) });
  } finally {
    if (current()) patch(viewId, { refreshing: false, refreshRequest: undefined });
  }
}
