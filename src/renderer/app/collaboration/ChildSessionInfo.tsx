// 协作子会话的只读状态栏。复用主会话的原生状态缓存和统计口径，不订阅第二条 IPC 流。
import { useCallback, useSyncExternalStore } from "react";
import type { ChatUsage, SessionLoadResult } from "@hcode/shared/types";
import { UsageIndicator } from "../composer/UsageIndicator";
import { sessionViews } from "../store/sessionViewSync";

interface ChildSessionInfoProps {
  sessionKey: string;
  running: boolean;
  model?: string;
  usage?: ChatUsage;
  history?: Pick<SessionLoadResult, "model" | "usage">;
}

/** 按执行身份订阅，晚打开面板也能读到已收到的状态。历史原生线程可能已经续聊，优先保留调用当时的模型和容量。 */
export function ChildSessionInfo({ sessionKey, running, model, usage, history }: ChildSessionInfoProps) {
  const subscribe = useCallback((notify: () => void) => sessionViews.subscribeState(sessionKey, notify), [sessionKey]);
  const snapshot = () => sessionViews.stateFor(sessionKey);
  const live = useSyncExternalStore(subscribe, snapshot, snapshot);
  const name = live?.model || model || history?.model;
  const metrics = { ...history?.usage, ...live?.usage, ...usage };

  return <div className="flex min-w-0 items-center justify-end gap-1 border-t border-border pt-2 text-ui-sm text-foreground-subtle">
    <UsageIndicator usage={metrics} childStatus={running ? "running" : "finished"} />
    <span className="truncate" title={name}>{name || (running ? "等待模型信息" : "模型未记录")}</span>
  </div>;
}
