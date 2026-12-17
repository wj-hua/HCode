// 子会话主从导航面板：上方紧凑列表（支持历史分组收起与整块列表收起）+ 下方独立滚动详情区，宽屏自动切左右双栏。
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  LayersIcon,
  ListIcon,
  XCircleIcon,
} from 'lucide-react';
import type { AgentInvocation, InvocationAgent } from '@hcode/shared/agentInvocation';
import { cn } from '@/components/lib/utils.js';
import { useAppStore } from '../store/appStore';
import { AGENT_BADGE_CLASS, AgentInvocationView, agentShortName } from './AgentInvocationView';
import {
  formatInvocationTime,
  groupInvocationThreads,
  partitionThreads,
  summarizeInvocation,
  type InvocationThread,
} from './invocationThreads';

const DEFAULT_LIST_HEIGHT = 236;
const MIN_LIST_HEIGHT = 116;
const MAX_LIST_HEIGHT = 420;

const savedListHeights = new Map<string, number>();

type AgentFilter = 'all' | InvocationAgent;

function ThreadStatusIcon({ thread, hasPending }: { thread: InvocationThread; hasPending: boolean }) {
  if (hasPending) {
    return <AlertTriangleIcon aria-label="等待审批" className="mt-0.5 size-3.5 shrink-0 text-amber-500" />;
  }
  if (thread.active) {
    return <span aria-label="运行中" className="mt-1.5 size-2 shrink-0 rounded-full bg-emerald-500 animate-pulse motion-reduce:animate-none" />;
  }
  if (thread.latest.status === 'succeeded') {
    return <CheckIcon aria-label="已完成" className="mt-0.5 size-3.5 shrink-0 text-emerald-500" />;
  }
  if (thread.latest.status === 'failed') {
    return <XCircleIcon aria-label="失败" className="mt-0.5 size-3.5 shrink-0 text-destructive" />;
  }
  return <AlertTriangleIcon aria-label="已中断或取消" className="mt-0.5 size-3.5 shrink-0 text-amber-500" />;
}

interface ThreadRowProps {
  thread: InvocationThread;
  selected: boolean;
  hasPending: boolean;
  onSelect: () => void;
}

function ThreadRow({ thread, selected, hasPending, onSelect }: ThreadRowProps) {
  const latest = thread.latest;
  const summary = summarizeInvocation(latest);
  const model = latest.input.model;
  return (
    <button
      type="button"
      aria-current={selected ? 'true' : undefined}
      onClick={onSelect}
      className={cn(
        'relative flex w-full items-start gap-2 rounded-lg border px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        selected
          ? 'border-brand/40 bg-brand/10'
          : 'border-transparent hover:bg-surface-hover',
      )}
    >
      {selected ? <span aria-hidden="true" className="absolute inset-y-1.5 left-0 w-0.5 rounded-r bg-brand" /> : null}
      <ThreadStatusIcon thread={thread} hasPending={hasPending} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className={cn('shrink-0 rounded px-1.5 py-px text-ui-xs font-semibold', AGENT_BADGE_CLASS[thread.agent])}>
            {agentShortName(thread.agent)}
          </span>
          <span className={cn('min-w-0 flex-1 truncate text-ui-sm', selected ? 'font-medium text-foreground' : 'text-foreground/90')}>
            {summary}
          </span>
          <span className="shrink-0 text-ui-xs tabular-nums text-foreground-subtlest">
            {formatInvocationTime(latest.createdAt)}
          </span>
        </div>
        <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-1.5 text-ui-xs text-foreground-subtle">
          <span>{latest.input.mode === 'execute' ? '执行' : '只读审核'}</span>
          {model ? <><span>·</span><span className="truncate">{model}</span></> : null}
          {thread.turns.length > 1 ? (
            <span className="rounded border border-brand/30 bg-brand/10 px-1 text-[11px] text-foreground">
              续接 · 第 {thread.turns.length} 轮
            </span>
          ) : null}
          {hasPending ? (
            <span className="rounded border border-amber-500/40 bg-amber-500/15 px-1 text-[11px] font-medium text-amber-700 dark:text-amber-300">
              待审批
            </span>
          ) : null}
        </div>
      </div>
    </button>
  );
}

/** 将连续且共享 batchId 的并行子任务聚成一块虚线微框，其余按单条渲染。 */
function renderThreadGroup(
  threads: readonly InvocationThread[],
  selectedThreadId: string,
  pendingSessionKeys: ReadonlySet<string>,
  onSelect: (thread: InvocationThread) => void,
) {
  const nodes: React.ReactNode[] = [];
  let index = 0;
  while (index < threads.length) {
    const thread = threads[index]!;
    if (thread.batchId) {
      const batch: InvocationThread[] = [thread];
      while (index + 1 < threads.length && threads[index + 1]!.batchId === thread.batchId) {
        batch.push(threads[++index]!);
      }
      if (batch.length > 1) {
        nodes.push(
          <div key={`batch:${thread.batchId}`} className="space-y-1 rounded-lg border border-dashed border-border bg-surface/30 p-1">
            <div className="flex items-center justify-between px-1.5 pt-0.5 text-ui-xs text-foreground-subtlest">
              <span className="inline-flex items-center gap-1">
                <LayersIcon className="size-3" aria-hidden="true" />
                并行批次 · {batch.length} 项任务
              </span>
              <span className="tabular-nums">{formatInvocationTime(batch[0]!.createdAt)}</span>
            </div>
            {batch.map(item => (
              <ThreadRow
                key={item.id}
                thread={item}
                selected={item.id === selectedThreadId}
                hasPending={item.turns.some(turn => pendingSessionKeys.has(turn.sessionKey))}
                onSelect={() => onSelect(item)}
              />
            ))}
          </div>,
        );
        index += 1;
        continue;
      }
    }
    nodes.push(
      <ThreadRow
        key={thread.id}
        thread={thread}
        selected={thread.id === selectedThreadId}
        hasPending={thread.turns.some(turn => pendingSessionKeys.has(turn.sessionKey))}
        onSelect={() => onSelect(thread)}
      />,
    );
    index += 1;
  }
  return nodes;
}

export interface AgentInvocationListProps {
  calls: AgentInvocation[];
  /** 主会话点击特定 MCP 调用或新调用启动时传入的定位目标。 */
  requestedInvocationId?: string;
  /** 用于按会话记住上下分隔高度。 */
  viewId?: string;
}

export function AgentInvocationList({ calls, requestedInvocationId, viewId }: AgentInvocationListProps) {
  const permissions = useAppStore(state => state.permissions);
  const pendingSessionKeys = useMemo(
    () => new Set(Object.values(permissions).map(request => request.sessionKey)),
    [permissions],
  );

  const threads = useMemo(() => groupInvocationThreads(calls), [calls]);
  const [filter, setFilter] = useState<AgentFilter>('all');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [listCollapsed, setListCollapsed] = useState(false);
  const [listHeight, setListHeight] = useState(() => (viewId ? savedListHeights.get(viewId) : undefined) ?? DEFAULT_LIST_HEIGHT);

  const [selectedInvocationId, setSelectedInvocationId] = useState<string | undefined>(
    () => requestedInvocationId ?? threads[0]?.latest.id,
  );
  const lastNewestActiveId = useRef<string | undefined>(threads.find(thread => thread.active)?.latest.id);

  // 响应来自主会话点击或外部打开面板时的显式定位请求。
  useEffect(() => {
    if (!requestedInvocationId) return;
    const owner = threads.find(thread => thread.turns.some(turn => turn.id === requestedInvocationId));
    if (!owner) return;
    setSelectedInvocationId(requestedInvocationId);
    setFilter(current => (current !== 'all' && current !== owner.agent ? 'all' : current));
    const { history } = partitionThreads(threads);
    if (history.some(item => item.id === owner.id)) {
      setHistoryOpen(true);
    }
  }, [requestedInvocationId, threads]);

  // 新一轮活动子会话开始时，自动聚焦新调用并收起历史分组，避免旧列表挡住实时进度。
  useEffect(() => {
    const newestActiveId = threads.find(thread => thread.active)?.latest.id;
    if (newestActiveId && newestActiveId !== lastNewestActiveId.current) {
      lastNewestActiveId.current = newestActiveId;
      setSelectedInvocationId(newestActiveId);
      setHistoryOpen(false);
      setFilter('all');
    } else if (!newestActiveId) {
      lastNewestActiveId.current = undefined;
    }
  }, [threads]);

  // 当前选中的记录不存在时回退到列表首条。
  const effectiveSelectedCall = useMemo(() => {
    if (selectedInvocationId) {
      for (const thread of threads) {
        const hit = thread.turns.find(turn => turn.id === selectedInvocationId);
        if (hit) return { thread, call: hit };
      }
    }
    const fallback = threads[0];
    return fallback ? { thread: fallback, call: fallback.latest } : null;
  }, [threads, selectedInvocationId]);

  const agentCounts = useMemo(() => {
    const counts = new Map<InvocationAgent, number>();
    for (const thread of threads) {
      counts.set(thread.agent, (counts.get(thread.agent) ?? 0) + 1);
    }
    return counts;
  }, [threads]);

  const visibleThreads = useMemo(
    () => (filter === 'all' ? threads : threads.filter(thread => thread.agent === filter)),
    [threads, filter],
  );
  const { current, history, hasActive } = useMemo(() => partitionThreads(visibleThreads), [visibleThreads]);

  if (!calls.length || !effectiveSelectedCall) return null;

  const currentIdx = Math.max(0, visibleThreads.findIndex(item => item.id === effectiveSelectedCall.thread.id));
  const stepThread = (delta: number) => {
    if (!visibleThreads.length) return;
    const next = visibleThreads[(currentIdx + delta + visibleThreads.length) % visibleThreads.length]!;
    setSelectedInvocationId(next.latest.id);
    if (history.some(item => item.id === next.id)) setHistoryOpen(true);
  };

  const startResize = (event: React.MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = listHeight;
    const onMove = (moveEvent: MouseEvent) => {
      const next = Math.max(MIN_LIST_HEIGHT, Math.min(MAX_LIST_HEIGHT, startHeight + (moveEvent.clientY - startY)));
      setListHeight(next);
      if (viewId) savedListHeights.set(viewId, next);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const showNavigator = threads.length > 1;
  const showAgentFilters = agentCounts.size > 1;
  const historyCallCount = history.reduce((sum, item) => sum + item.turns.length, 0);

  return (
    <section
      aria-label="当前会话的 AI 工具调用"
      data-list-collapsed={listCollapsed || !showNavigator ? 'true' : 'false'}
      className="invocation-master-detail flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      {showNavigator ? (
        listCollapsed ? (
          <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border bg-surface/50 px-3">
            <button
              type="button"
              onClick={() => setListCollapsed(false)}
              className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-ui-xs font-medium text-foreground hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <ListIcon className="size-3.5 text-foreground-subtle" aria-hidden="true" />
              展开列表（{visibleThreads.length}）
            </button>
            <div className="flex items-center gap-1 text-ui-xs tabular-nums text-foreground-subtle">
              <button
                type="button"
                aria-label="上一个子会话"
                onClick={() => stepThread(-1)}
                className="inline-flex size-6 items-center justify-center rounded border border-border bg-background hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ChevronLeftIcon className="size-3.5" aria-hidden="true" />
              </button>
              <span className="px-1">{currentIdx + 1} / {visibleThreads.length}</span>
              <button
                type="button"
                aria-label="下一个子会话"
                onClick={() => stepThread(1)}
                className="inline-flex size-6 items-center justify-center rounded border border-border bg-background hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <ChevronRightIcon className="size-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>
        ) : (
          <>
            <div
              className="invocation-list-pane flex min-h-0 shrink-0 flex-col bg-surface/35"
              style={{ height: `${listHeight}px` }}
            >
              <div className="flex shrink-0 items-center justify-between gap-2 px-2.5 pb-1 pt-2">
                <div role="group" aria-label="按 AI 筛选子会话" className="flex min-w-0 flex-wrap items-center gap-1">
                  <button
                    type="button"
                    aria-pressed={filter === 'all'}
                    onClick={() => setFilter('all')}
                    className={cn(
                      'rounded-full border px-2 py-0.5 text-ui-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      filter === 'all'
                        ? 'border-border bg-background font-medium text-foreground'
                        : 'border-transparent text-foreground-subtle hover:bg-surface-hover',
                    )}
                  >
                    全部 {threads.length}
                  </button>
                  {showAgentFilters ? Array.from(agentCounts.entries()).map(([agent, count]) => (
                    <button
                      key={agent}
                      type="button"
                      aria-pressed={filter === agent}
                      onClick={() => setFilter(agent)}
                      className={cn(
                        'rounded-full border px-2 py-0.5 text-ui-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        filter === agent
                          ? 'border-border bg-background font-medium text-foreground'
                          : 'border-transparent text-foreground-subtle hover:bg-surface-hover',
                      )}
                    >
                      {agentShortName(agent)} {count}
                    </button>
                  )) : null}
                </div>

                <button
                  type="button"
                  onClick={() => setListCollapsed(true)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-background/70 px-2 py-0.5 text-ui-xs text-foreground-subtle hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ChevronUpIcon className="size-3" aria-hidden="true" />
                  收起列表
                </button>
              </div>

              <div className="min-h-0 flex-1 space-y-1 overflow-y-auto overscroll-contain px-2 pb-2">
                {current.length ? (
                  <div className="space-y-1">
                    <p className="px-1.5 pt-1 text-ui-xs font-medium text-foreground-subtlest">
                      {hasActive ? `进行中（${current.length}）` : '最近调用'}
                    </p>
                    {renderThreadGroup(
                      current,
                      effectiveSelectedCall.thread.id,
                      pendingSessionKeys,
                      thread => setSelectedInvocationId(thread.latest.id),
                    )}
                  </div>
                ) : null}

                {history.length ? (
                  <div className="pt-1">
                    <button
                      type="button"
                      aria-expanded={historyOpen}
                      onClick={() => setHistoryOpen(open => !open)}
                      className={cn(
                        'flex w-full items-center justify-between gap-2 rounded-md border px-2 py-1 text-ui-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        historyOpen
                          ? 'border-transparent text-foreground-subtle hover:bg-surface-hover'
                          : 'border-border bg-background/60 text-foreground-subtle hover:bg-surface-hover hover:text-foreground',
                      )}
                    >
                      <span className="inline-flex items-center gap-1 font-medium">
                        {historyOpen ? <ChevronDownIcon className="size-3.5" aria-hidden="true" /> : <ChevronRightIcon className="size-3.5" aria-hidden="true" />}
                        历史子会话（{historyCallCount}）
                      </span>
                      <span className="text-brand">{historyOpen ? '收起历史' : '展开'}</span>
                    </button>
                    {historyOpen ? (
                      <div className="mt-1 space-y-1">
                        {renderThreadGroup(
                          history,
                          effectiveSelectedCall.thread.id,
                          pendingSessionKeys,
                          thread => setSelectedInvocationId(thread.latest.id),
                        )}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </div>

            <div
              role="separator"
              aria-orientation="horizontal"
              aria-label="调整子会话列表高度"
              onMouseDown={startResize}
              className="invocation-split-divider flex h-2.5 shrink-0 cursor-row-resize select-none items-center justify-center border-y border-border bg-surface/40 hover:bg-brand/15"
            >
              <span aria-hidden="true" className="h-0.5 w-8 rounded-full bg-border-hover" />
            </div>
          </>
        )
      ) : null}

      <AgentInvocationView
        call={effectiveSelectedCall.call}
        thread={effectiveSelectedCall.thread}
        onSelectTurn={setSelectedInvocationId}
      />
    </section>
  );
}
