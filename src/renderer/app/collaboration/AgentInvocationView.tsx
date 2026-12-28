// 单个子会话线程的独立详情区：吸顶身份栏 + 续接轮次切换 + 执行过程/输出结果/提示词分段独立滚动。
import { useEffect, useMemo, useState } from 'react';
import { CopyIcon, FolderLockIcon, SquareIcon } from 'lucide-react';
import type { AgentInvocation, InvocationAgent } from '@hcode/shared/agentInvocation';
import { AGENTS } from '@hcode/shared/agents';
import { cn } from '@/components/lib/utils.js';
import { Button } from '@/components/ui/button.js';
import { MessageResponse } from '@/components/ai-elements/message.js';
import { toast } from '@/components/ui/toast.js';
import { hcode } from '../bridge';
import { useAppStore } from '../store/appStore';
import { Timeline } from '../conversation/Timeline';
import { PermissionCard } from '../conversation/PermissionCard';
import { ChildSessionInfo } from './ChildSessionInfo';
import { useChildHistory } from './useChildHistory';
import { useAgentInvocationStore } from './agentInvocationStore';
import {
  formatInvocationTime,
  isActiveInvocation,
  summarizeInvocation,
  type InvocationThread,
} from './invocationThreads';

type DetailTab = 'steps' | 'output' | 'prompt';

const STATUS_LABELS: Record<AgentInvocation['status'], string> = {
  running: '正在调用',
  stopping: '等待原生停止确认',
  succeeded: '已完成',
  failed: '调用失败',
  cancelled: '已取消',
  interrupted: '已中断 · 需核对',
};

export const AGENT_BADGE_CLASS: Record<InvocationAgent, string> = {
  dsh: 'bg-blue-500/15 text-blue-700 dark:text-blue-300',
  api: 'bg-violet-500/15 text-violet-700 dark:text-violet-300',
  codex: 'bg-teal-500/15 text-teal-700 dark:text-teal-300',
  agy: 'bg-sky-500/15 text-sky-700 dark:text-sky-300',
  claude: 'bg-orange-500/15 text-orange-700 dark:text-orange-300',
};

export function agentShortName(agent: InvocationAgent): string {
  return agent === 'agy' ? 'AGY' : AGENTS[agent].name;
}

function defaultTabForCall(call: AgentInvocation, hasPendingApproval: boolean): DetailTab {
  if (isActiveInvocation(call) || hasPendingApproval) return 'steps';
  if (call.output || call.error || call.writeFeedback?.length) return 'output';
  return 'steps';
}

function statusPillClass(status: AgentInvocation['status'], pending: boolean): string {
  if (pending) return 'bg-amber-500/15 text-amber-700 dark:text-amber-300';
  if (status === 'running' || status === 'stopping') return 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300';
  if (status === 'failed') return 'bg-destructive/15 text-destructive';
  if (status === 'interrupted') return 'bg-amber-500/15 text-amber-700 dark:text-amber-300';
  return 'bg-surface text-foreground-subtle';
}

export interface AgentInvocationViewProps {
  /** 单条调用记录（保持向后兼容调用方式）。 */
  call: AgentInvocation;
  /** 可选：所属续接线程；多轮续接时在吸顶头提供轮次切换胶囊。 */
  thread?: InvocationThread;
  /** 切换线程内轮次时的回调，由外层列表持有选中状态。 */
  onSelectTurn?: (invocationId: string) => void;
}

/** 展示单个子会话的完整详情；滚动严格隔离在本组件内部，不会串到相邻子会话。 */
export function AgentInvocationView({ call, thread, onSelectTurn }: AgentInvocationViewProps) {
  const [cancelError, setCancelError] = useState('');
  const [cancelling, setCancelling] = useState(false);

  const liveRows = useAgentInvocationStore(state => state.rows[call.sessionKey]);
  const permissions = useAppStore(state => state.permissions);
  const running = isActiveInvocation(call);
  const pending = useMemo(
    () => Object.values(permissions).filter(request => request.sessionKey === call.sessionKey),
    [permissions, call.sessionKey],
  );
  const { history, error: historyError } = useChildHistory(
    call.input.agent,
    call.source.projectPath,
    running || liveRows ? undefined : call.nativeSessionId,
  );
  const rows = liveRows ?? history?.rows;

  const [tab, setTab] = useState<DetailTab>(() => defaultTabForCall(call, pending.length > 0));
  const [userPickedTab, setUserPickedTab] = useState(false);

  // 切换到另一条子会话或另一轮续接时，按该条状态自动落到最合适的默认页签。
  useEffect(() => {
    setCancelError('');
    setUserPickedTab(false);
    setTab(defaultTabForCall(call, pending.length > 0));
  }, [call.id]);

  // 当前会话从运行中自然结束并产生结果时，若用户未手动切走，自动切到输出结果。
  useEffect(() => {
    if (userPickedTab) return;
    if (pending.length > 0) {
      setTab('steps');
      return;
    }
    if (!running && (call.output || call.error || call.writeFeedback?.length)) {
      setTab('output');
    }
  }, [running, pending.length, Boolean(call.output), Boolean(call.error), Boolean(call.writeFeedback?.length), userPickedTab]);

  const selectTab = (next: DetailTab) => {
    setUserPickedTab(true);
    setTab(next);
  };

  const cancel = async () => {
    setCancelling(true);
    setCancelError('');
    try {
      await hcode.invoke('agentInvocation:cancel', call.id);
    } catch (reason) {
      setCancelError(String(reason));
    } finally {
      setCancelling(false);
    }
  };

  const copyText = (text: string, label: string) => {
    void hcode.invoke('app:copyText', text).then(() => toast(`已复制${label}`));
  };

  const summary = summarizeInvocation(call);
  const turns = thread && thread.turns.length > 1 ? thread.turns : null;
  const stepCount = rows ? rows.filter(row => row.kind !== 'turnHeader').length : 0;
  const copyTarget = tab === 'prompt' ? { text: call.input.prompt, label: '提示词' } : call.output ? { text: call.output, label: '结果' } : null;

  return (
    <article
      aria-label={`${AGENTS[call.input.agent].name} 调用`}
      data-invocation-id={call.id}
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-background"
    >
      {/* 吸顶身份栏：无论正文滚多长，始终锁明当前正在阅读的子会话身份与操作。 */}
      <header className="shrink-0 border-b border-border bg-surface/60 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div aria-live="polite" className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className={cn('shrink-0 rounded px-1.5 py-0.5 text-ui-xs font-semibold', AGENT_BADGE_CLASS[call.input.agent])}>
              {AGENTS[call.input.agent].name}
            </span>
            <span className="truncate font-medium text-foreground">
              {call.writeScope ? `并行任务 · ${call.writeScope.taskKey}` : call.input.mode === 'execute' ? '执行' : '只读审核 / 研究'}
            </span>
            <span className={cn('inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-ui-xs font-medium', statusPillClass(call.status, pending.length > 0))}>
              {running ? <span aria-hidden="true" className="size-1.5 rounded-full bg-current animate-pulse motion-reduce:animate-none" /> : null}
              {pending.length > 0 ? '等待你的审批' : STATUS_LABELS[call.status]}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {call.status === 'running' ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={cancelling}
                onClick={() => void cancel()}
                className="h-7 border-destructive/40 px-2 text-ui-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
              >
                <SquareIcon className="size-3" aria-hidden="true" />
                {cancelling ? '停止中…' : '停止调用'}
              </Button>
            ) : copyTarget ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => copyText(copyTarget.text, copyTarget.label)}
                className="h-7 px-2 text-ui-xs text-foreground-subtle hover:text-foreground"
              >
                <CopyIcon className="size-3" aria-hidden="true" />
                复制{copyTarget.label}
              </Button>
            ) : null}
          </div>
        </div>

        <p className="mt-1 truncate text-ui-xs text-foreground-subtle" title={summary}>
          {formatInvocationTime(call.createdAt)} · {summary}
        </p>

        {turns ? (
          <div role="group" aria-label="同一子会话轮次" className="mt-2 flex flex-wrap items-center gap-1">
            <span className="mr-0.5 text-ui-xs text-foreground-subtlest">同一子会话：</span>
            {turns.map((turn, index) => {
              const selected = turn.id === call.id;
              const turnRunning = isActiveInvocation(turn);
              return (
                <button
                  key={turn.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => onSelectTurn?.(turn.id)}
                  className={cn(
                    'rounded-md border px-2 py-0.5 text-ui-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    selected
                      ? 'border-brand/45 bg-brand/15 font-medium text-foreground'
                      : 'border-border bg-background/60 text-foreground-subtle hover:bg-surface-hover hover:text-foreground',
                  )}
                >
                  第 {index + 1} 轮{turnRunning ? ' · 进行中' : ` · ${formatInvocationTime(turn.createdAt)}`}
                </button>
              );
            })}
          </div>
        ) : null}
      </header>

      {/* 分段页签：将执行过程、最终结果、提示词与边界分离，避免互相挤压。 */}
      <div role="tablist" aria-label="子会话内容分区" className="flex shrink-0 items-center gap-1 border-b border-border px-3.5">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'steps'}
          onClick={() => selectTab('steps')}
          className={cn(
            'inline-flex items-center gap-1.5 border-b-2 px-2.5 py-2 text-ui-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            tab === 'steps' ? 'border-brand text-foreground' : 'border-transparent text-foreground-subtle hover:text-foreground',
          )}
        >
          <span>执行过程</span>
          {stepCount > 0 ? <span className="rounded-full bg-surface px-1.5 text-ui-xs text-foreground-subtle">{stepCount}</span> : null}
          {pending.length > 0 ? <span aria-label="有待审批项" className="size-1.5 rounded-full bg-amber-500" /> : null}
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={tab === 'output'}
          onClick={() => selectTab('output')}
          className={cn(
            'inline-flex items-center gap-1.5 border-b-2 px-2.5 py-2 text-ui-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            tab === 'output' ? 'border-brand text-foreground' : 'border-transparent text-foreground-subtle hover:text-foreground',
          )}
        >
          <span>输出结果</span>
          {call.error || call.writeFeedback?.length ? <span aria-label="含异常或反馈" className="size-1.5 rounded-full bg-destructive" /> : null}
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={tab === 'prompt'}
          onClick={() => selectTab('prompt')}
          className={cn(
            'inline-flex items-center gap-1.5 border-b-2 px-2.5 py-2 text-ui-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            tab === 'prompt' ? 'border-brand text-foreground' : 'border-transparent text-foreground-subtle hover:text-foreground',
          )}
        >
          <span>{call.writeScope ? '提示词与边界' : '提示词'}</span>
        </button>
      </div>

      {/* 独立滚动正文区：仅展示当前子会话的当前页签内容。 */}
      <div role="tabpanel" className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3.5 py-3">
        {cancelError ? <p role="alert" className="mb-3 whitespace-pre-wrap rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-ui-sm text-destructive">{cancelError}</p> : null}

        {tab === 'steps' ? (
          <div className="min-w-0 max-w-full space-y-3">
            {pending.map(request => <PermissionCard key={request.interactionId} request={request} workspacePath={call.source.projectPath} />)}
            {call.error ? <p role="alert" className="whitespace-pre-wrap rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-ui-sm text-destructive">{call.error}</p> : null}
            {historyError ? <p role="alert" className="text-ui-sm text-destructive">读取子会话失败：{historyError}</p> : null}
            {rows ? <Timeline rows={rows} workspacePath={call.source.projectPath} permissions={{}} running={running} canFork={false} canResend={false} highlightedRowId={null} /> : null}
            {!rows && !historyError ? (
              <p className="text-ui-sm text-foreground-subtle">{running ? '等待原生执行事件…' : '原生会话记录按需读取，或本次调用未生成执行过程行。'}</p>
            ) : null}
          </div>
        ) : null}

        {tab === 'output' ? (
          <div className="min-w-0 max-w-full space-y-3">
            <button
              type="button"
              onClick={() => selectTab('prompt')}
              className="flex w-full items-center justify-between gap-2 rounded-lg border border-border bg-surface/50 px-2.5 py-1.5 text-left text-ui-xs hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="shrink-0 font-medium text-foreground-subtle">主 AI 提示词</span>
              <span className="min-w-0 flex-1 truncate text-foreground-subtle">{summary}</span>
              <span className="shrink-0 text-brand">查看</span>
            </button>

            {call.writeFeedback?.length ? (
              <div className="rounded-lg border border-destructive/30 bg-destructive/8 p-3 text-ui-sm">
                <p className="font-medium text-destructive">写入反馈 · 主 AI 需核对分工</p>
                {call.writeFeedback.map((feedback, index) => (
                  <p key={index} className="mt-1.5 break-all text-destructive">
                    {feedback.path}：{feedback.error}<br />{feedback.guidance}
                  </p>
                ))}
              </div>
            ) : null}

            {call.error ? (
              <p role="alert" className="whitespace-pre-wrap rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-ui-sm text-destructive">
                {call.error}
              </p>
            ) : null}

            {call.output ? (
              <MessageResponse>{call.output}</MessageResponse>
            ) : !call.error ? (
              <div className="rounded-lg border border-border bg-surface/40 p-3 text-ui-sm text-foreground-subtle">
                <p>{running ? '子会话正在执行中，结束后最终结果会自动展示在这里。' : '本次调用没有返回文本结果。'}</p>
                {running ? (
                  <Button type="button" variant="ghost" size="sm" onClick={() => selectTab('steps')} className="mt-2 h-7 px-2 text-ui-xs text-brand">
                    查看实时执行过程
                  </Button>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        {tab === 'prompt' ? (
          <div className="min-w-0 max-w-full space-y-3">
            {call.writeScope ? (
              <div className="rounded-lg border border-border bg-surface/50 p-3 text-ui-sm">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                    <FolderLockIcon className="size-3.5 text-foreground-subtle" aria-hidden="true" />
                    并行任务：{call.writeScope.taskKey}
                  </span>
                  <span className="text-ui-xs text-foreground-subtle">{call.writeScope.allowedPaths.length} 个文件</span>
                </div>
                <p className="mt-1 text-ui-xs text-foreground-subtle">仅通过宿主工具修改以下文件；子任务不运行构建或测试。</p>
                <ul className="mt-2 space-y-1">
                  {call.writeScope.allowedPaths.map(path => (
                    <li key={path} className="break-all rounded border border-border bg-background px-2 py-1 font-mono text-ui-xs text-foreground">
                      {path}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <div className="space-y-1.5">
              <p className="text-ui-xs font-medium text-foreground-subtle">主 AI 提供的提示词</p>
              <p className="whitespace-pre-wrap break-words rounded-lg border border-border bg-surface/40 p-3 text-ui-sm text-foreground">
                {call.input.prompt}
              </p>
            </div>
          </div>
        ) : null}
      </div>

      {/* 固定底栏：始终展示当前选中调用的模型、上下文圆环与输出速率。 */}
      <footer className="shrink-0 bg-background px-3.5 pb-2.5">
        <ChildSessionInfo
          sessionKey={call.sessionKey}
          running={running}
          model={call.input.model}
          usage={call.usage}
          history={history}
        />
      </footer>
    </article>
  );
}
