// 子任务沿用原生时间线；活动回合展示流式行，历史回合从所属 Provider 读取。
import type { CollaborationTask } from "@hcode/shared/collaboration";
import { Timeline } from "../conversation/Timeline";
import { useCollaborationStore } from "./collaborationStore";
import { ChildSessionInfo } from "./ChildSessionInfo";
import { useChildHistory } from "./useChildHistory";

/** 执行、审查与专家记录共用此入口。即便没有消息行，也可查看已有的模型和统计。 */
export function TaskTranscript({ task, projectPath }: { task: CollaborationTask; projectPath: string }) {
  const live = useCollaborationStore((state) => state.rows[task.sessionKey]);
  const running = task.status === "running";
  const { history, error } = useChildHistory(task.agent, projectPath, running ? undefined : task.nativeSessionId);
  const rows = running ? live : history?.rows ?? live;
  const pending = task.nativeSessionId ? "正在读取原生记录…" : "未建立原生会话；请查看任务错误。";
  return <div className="min-w-0 space-y-3">
    {error ? <p role="alert" className="text-destructive">读取执行记录失败：{error}</p> : null}
    {!error && !rows ? <p className="text-foreground-subtle">{running ? "等待原生执行事件…" : pending}</p> : null}
    {rows?.length === 0 ? <p className="text-foreground-subtle">原生会话尚无消息记录。</p> : null}
    {rows?.length ? <Timeline rows={rows} workspacePath={projectPath} permissions={{}} running={running} canFork={false} canResend={false} highlightedRowId={null} /> : null}
    <ChildSessionInfo sessionKey={task.sessionKey} running={running} model={task.model} usage={task.usage} history={history} />
  </div>;
}
