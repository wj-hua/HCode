// 主会话时间线里 HCode call_agent / call_agents 工具调用块的快捷定位按钮；点击直接在右侧面板定位对应子会话。
import { useMemo } from 'react';
import { ArrowUpRightIcon } from 'lucide-react';
import { invocationBelongsToSource } from '@hcode/shared/agentInvocation';
import type { PresentationConversation } from '@hcode/shared/collaborationPresentation';
import type { ToolCallRow } from '@zcode/shared/zcode-protocol-v4';
import { cn } from '@/components/lib/utils.js';
import { useUiStore } from '../store/uiStore';
import { useAgentInvocationStore } from './agentInvocationStore';
import { agentShortName } from './AgentInvocationView';
import { isActiveInvocation, matchToolCallToInvocation } from './invocationThreads';

const LINK_STATUS_LABELS = {
  running: '运行中',
  stopping: '停止中',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
} as const;

export function InvocationLinkChip({
  row,
  presentation,
}: {
  row: ToolCallRow;
  presentation: PresentationConversation & { viewId: string };
}) {
  const allCalls = useAgentInvocationStore(state => state.calls);
  const matched = useMemo(() => {
    const sourceCalls = Object.values(allCalls).filter(call => invocationBelongsToSource(call, presentation));
    return matchToolCallToInvocation(row, sourceCalls);
  }, [allCalls, presentation, row]);

  if (!matched) return null;

  const active = isActiveInvocation(matched);
  const openTarget = () => {
    useUiStore.getState().setSidePanel({
      type: 'collaboration',
      viewId: presentation.viewId,
      intent: 'records',
      invocationId: matched.id,
    });
  };

  return (
    <div className="mt-1 pl-6">
      <button
        type="button"
        onClick={openTarget}
        className={cn(
          'inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-0.5 text-ui-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          active
            ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/15 dark:text-emerald-300'
            : 'border-brand/30 bg-brand/8 text-brand hover:bg-brand/15',
        )}
      >
        {active ? <span aria-hidden="true" className="size-1.5 rounded-full bg-current animate-pulse motion-reduce:animate-none" /> : null}
        <span className="truncate">
          在右侧查看子会话 · {agentShortName(matched.input.agent)} · {LINK_STATUS_LABELS[matched.status]}
        </span>
        <ArrowUpRightIcon className="size-3 shrink-0" aria-hidden="true" />
      </button>
    </div>
  );
}
