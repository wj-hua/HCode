// 当前会话的协作与子会话入口；默认聚焦主会话委派的子会话，仅在存在或主动发起协作计划时展示计划页签。
import { ResearchDraftPanel } from "./ResearchDraftPanel";
import { useAgentInvocations } from './useAgentInvocations';
import { AgentInvocationList } from './AgentInvocationList';
import { createPortal } from "react-dom";
import { SidePanel } from "../conversation/SidePanel";
import { useUiStore } from "../store/uiStore";
import type { WorkMode } from "../composer/workMode";
import { useEffect, useRef, useState } from "react";
import type { CollaborationSnapshot } from "@hcode/shared/collaboration";
import { CodeDraftPanel } from "./CodeDraftPanel";
import { ExpertDraftPanel } from "./ExpertDraftPanel";
import { EXPERT_LIMITS } from "@hcode/shared/experts";
import { NetworkIcon } from "lucide-react";
import type { CollaborationWorkerAgent } from "@hcode/shared/collaboration";
import { AGENTS } from "@hcode/shared/agents";
import { getDefaultModel } from "@hcode/shared/types";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { useAppStore, type Conversation } from "../store/appStore";
import { useCollaborationSession } from "./useCollaborationSession";
import { useCollaborationStore } from "./collaborationStore";
import { CollaborationRecovery } from "./CollaborationRecovery";
import { CollaborationRunView, RUN_LABELS } from "./CollaborationRunView";
import { isActiveInvocation } from "./invocationThreads";

type PanelSection = "invocations" | "plans";

const panelPositions = new Map<string, { selectedId?: string; scrollTop: number }>();

export function CollaborationPanel({ conversation, currentInput, workMode, attachmentBlocked, onStarted }: { conversation: Conversation; currentInput: string; workMode: WorkMode; attachmentBlocked?: string; onStarted(input: string): void }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const submittedInput = useRef("");
  const panel = useUiStore(state => state.sidePanel);
  const setSidePanel = useUiStore(state => state.setSidePanel);
  const open = panel?.type === "collaboration" && panel.viewId === conversation.viewId;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [portal, setPortal] = useState<HTMLElement | null>(null);
  useEffect(() => { setPortal(document.getElementById("conversation-workspace-body")); }, []);
  const close = () => { setSidePanel(null); requestAnimationFrame(() => trigger.current?.focus()); };
  const [objective, setObjective] = useState("");
  const [mode, setMode] = useState<"research" | "code" | "experts">("research");
  const [executor, setExecutor] = useState<CollaborationWorkerAgent>(conversation.agent === "codex" ? "claude" : "codex");
  const [executorModel, setExecutorModel] = useState("");
  const [reviewer, setReviewer] = useState<"default" | CollaborationWorkerAgent>("default");
  const [reviewerModel, setReviewerModel] = useState("");
  const [selectedId, setSelectedId] = useState<string | undefined>(panelPositions.get(conversation.viewId)?.selectedId);
  const { runs, active, capabilities, checkingCapabilities, sourceCapability, sourceBusy, error: sessionError } = useCollaborationSession(conversation, open);
  const invocations = useAgentInvocations(conversation);

  const requestedId = open ? panel.runId : undefined;
  const requestedInvocationId = open ? panel.invocationId : undefined;
  const requestedPlanIntent = open && panel.intent === "plan";
  const selected = requestedId ? runs.find(run => run.id === requestedId) : runs.find(run => run.id === selectedId) ?? runs[0];

  const hasInvocations = invocations.calls.length > 0;
  const hasPlans = Boolean(active || runs.length > 0 || requestedPlanIntent || workMode !== "chat");
  const [section, setSection] = useState<PanelSection>(() => (hasInvocations && !requestedPlanIntent && !requestedId ? "invocations" : "plans"));

  useEffect(() => { setExecutor(conversation.agent === "codex" ? "claude" : "codex"); }, [conversation.agent]);
  useEffect(() => { if (open) setObjective(currentInput); }, [panel]);
  useEffect(() => { setMode(workMode === "experts" ? "experts" : "research"); }, [workMode]);

  // 根据打开意图自动落到子会话视图或协作计划视图。
  useEffect(() => {
    if (!open) return;
    if (requestedInvocationId) {
      setSection("invocations");
    } else if (requestedPlanIntent || requestedId) {
      setSection("plans");
    } else if (hasInvocations && !active) {
      setSection("invocations");
    } else if (!hasInvocations) {
      setSection("plans");
    }
  }, [open, requestedInvocationId, requestedPlanIntent, requestedId, hasInvocations, Boolean(active)]);

  const activeSection: PanelSection = hasInvocations ? (hasPlans ? section : "invocations") : "plans";

  useEffect(() => {
    if (!open || activeSection !== "plans" || !scrollRef.current) return;
    scrollRef.current.scrollTop = panelPositions.get(conversation.viewId)?.scrollTop ?? 0;
  }, [open, activeSection]);

  const selectRun = (id: string) => {
    setSidePanel({ type: "collaboration", viewId: conversation.viewId, intent: "records", runId: id });
    setSelectedId(id);
    setSection("plans");
    panelPositions.set(conversation.viewId, { selectedId: id, scrollTop: 0 });
  };

  const acceptRun = (run: CollaborationSnapshot, input: string) => {
    useCollaborationStore.getState().accept(run);
    selectRun(run.id);
    setObjective("");
    onStarted(input);
    setSidePanel({ type: "collaboration", viewId: conversation.viewId, intent: "records", runId: run.id });
  };

  const unavailable = attachmentBlocked ?? (checkingCapabilities ? "正在核对当前会话及 AI 能力…" : sourceBusy ? "请先完成当前回合或消息队列" : undefined);
  const settings = useAppStore(state => state.settings);
  const nativePreferences = (["claude", "codex"] as const).map(agent => {
    const model = getDefaultModel(settings, agent);
    return { agent, ...(model ? { model } : {}) };
  });

  const runningInvocationCount = invocations.calls.filter(isActiveInvocation).length;
  const triggerLabel = invocations.running
    ? `AI 子会话进行中（${runningInvocationCount}）`
    : active
      ? RUN_LABELS[active.status]
      : hasInvocations
        ? `AI 子会话（${invocations.calls.length}）`
        : "协作计划与记录";

  const panelTitle = hasInvocations && hasPlans ? (
    <div role="tablist" aria-label="面板视图切换" className="inline-flex items-center gap-0.5 rounded-lg border border-border bg-surface p-0.5">
      <button
        type="button"
        role="tab"
        aria-selected={activeSection === "invocations"}
        onClick={() => setSection("invocations")}
        className={cn(
          "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-ui-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          activeSection === "invocations" ? "bg-background text-foreground shadow-xs" : "text-foreground-subtle hover:text-foreground",
        )}
      >
        <span>子会话</span>
        <span className={cn("rounded-full px-1.5 text-[11px] tabular-nums", activeSection === "invocations" ? "bg-brand/15 text-brand" : "bg-surface text-foreground-subtle")}>
          {invocations.calls.length}
        </span>
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeSection === "plans"}
        onClick={() => setSection("plans")}
        className={cn(
          "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-ui-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          activeSection === "plans" ? "bg-background text-foreground shadow-xs" : "text-foreground-subtle hover:text-foreground",
        )}
      >
        <span>协作计划</span>
        {runs.length > 0 ? <span className="rounded-full bg-surface px-1.5 text-[11px] tabular-nums text-foreground-subtle">{runs.length}</span> : null}
      </button>
    </div>
  ) : hasInvocations ? (
    <div className="flex items-center gap-2">
      <span>AI 子会话</span>
      <span className="rounded-full bg-brand/15 px-1.5 py-px text-ui-xs font-medium tabular-nums text-brand">
        {invocations.calls.length}
      </span>
    </div>
  ) : "协作计划与任务";

  const panelActions = runningInvocationCount > 0 ? (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/15 px-2 py-0.5 text-ui-xs font-medium text-emerald-700 dark:text-emerald-300">
      <span aria-hidden="true" className="size-1.5 rounded-full bg-emerald-500 animate-pulse motion-reduce:animate-none" />
      {runningInvocationCount} 运行中
    </span>
  ) : undefined;

  return <>
    <div className="mb-2 flex items-center gap-2 text-ui-sm">
      <Button ref={trigger} variant="ghost" size="sm" className="focus-visible:ring-2 focus-visible:ring-ring active:brightness-90" onClick={() => setSidePanel({ type: "collaboration", viewId: conversation.viewId, intent: "records" })}><NetworkIcon />{triggerLabel}</Button>
    </div>
    {portal ? createPortal(<div hidden={!open} inert={!open}>
      <SidePanel label="协作任务面板" title={panelTitle} actions={panelActions} onClose={close} focus={open} collaboration>
        {activeSection === "invocations" ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            {invocations.error ? <p role="alert" className="shrink-0 border-b border-border bg-destructive/10 px-3.5 py-2 text-ui-sm text-destructive">{invocations.error}</p> : null}
            <AgentInvocationList
              calls={invocations.calls}
              requestedInvocationId={requestedInvocationId}
              viewId={conversation.viewId}
            />
          </div>
        ) : (
          <div ref={scrollRef} onScroll={() => panelPositions.set(conversation.viewId, { selectedId, scrollTop: scrollRef.current?.scrollTop ?? 0 })} className="min-h-0 flex-1 overflow-y-auto p-4">
            <p className="mb-3 text-ui-sm text-foreground-subtle">当前 AI 制定计划与汇总，其他 AI 执行和独立审查。关闭面板后任务继续。</p>
            {sessionError ? <p role="alert" className="mb-3 whitespace-pre-wrap text-destructive">{sessionError}</p> : null}
            <CollaborationRecovery />
            {invocations.error ? <p role="alert" className="mb-3 text-destructive">{invocations.error}</p> : null}
            {attachmentBlocked ? <p role="status" className="mb-3">{attachmentBlocked}</p> : null}
            {active ? <p role="status" className="mb-3 text-foreground-subtle">{active.status === "stopping" ? "等待原生中断确认，尚未暂停或停止" : "关闭此窗口后协作会继续；下方可暂停接管或停止"}</p> : <details open={requestedPlanIntent || !selected && !hasInvocations} className="mb-4"><summary className="mb-3 cursor-pointer font-medium">{selected || hasInvocations ? "手动制定新的计划" : "制定协作计划"}</summary><form onSubmit={event => event.preventDefault()} className="mb-4 flex flex-col gap-3 rounded-lg border border-border p-3">
              <p className="text-foreground-subtle">发起者：{AGENTS[conversation.agent].name}（当前会话）</p>
              {!sourceCapability?.canInitiate ? <p role="status">{sourceCapability?.reason ?? "正在检查当前线程的委派能力…"}</p> : <>
                {mode === "experts" ? <p className="text-ui-sm">专家评审 · 当前 AI 推荐，用户调整并确认团队</p> : <label className="flex flex-col gap-1">协作任务<select aria-label="协作任务类型" value={mode} onChange={event => setMode(event.target.value as "research" | "code")} className="min-w-0 w-full rounded-md border border-border bg-background p-1 focus-visible:ring-2 focus-visible:ring-ring"><option value="research">只读调研</option><option value="code">隔离代码交付</option></select></label>}
                <div><p className="text-ui-sm text-foreground-subtle">当前输入目标（保留在聊天输入框）</p><p className="mt-1 whitespace-pre-wrap">{objective || "请在输入框填写任务目标，再打开计划。"}</p></div>
                {mode === "experts" ? <ExpertDraftPanel conversation={conversation} input={{ objective, turnLimit: EXPERT_LIMITS.defaultProfileTurns, backendPreferences: nativePreferences }} capabilities={capabilities ?? []} unavailable={unavailable} onStarted={acceptRun} /> : mode === "code" ? <CodeDraftPanel conversation={conversation} input={{ objective, backendPreferences: nativePreferences }} capabilities={capabilities ?? []} unavailable={unavailable} onStarted={acceptRun} /> : <>
                <label className="flex flex-col gap-1">执行者<select value={executor} onChange={(event) => { setExecutor(event.target.value as CollaborationWorkerAgent); setExecutorModel(""); }} className="min-w-0 w-full rounded-md border border-border bg-background p-1 focus-visible:ring-2 focus-visible:ring-ring">{(["codex", "claude", "agy"] as const).map(agent => <option key={agent} value={agent} disabled={!capabilities?.find(entry => entry.agent === agent)?.canExecute}>{agent === "agy" ? "Antigravity / Gemini" : AGENTS[agent].name}</option>)}</select></label>
                {executor === "agy" ? <label className="flex flex-col gap-1">执行模型<select required value={executorModel} onChange={event => setExecutorModel(event.target.value)} className="min-w-0 w-full rounded-md border border-border bg-background p-1"><option value="">选择当前账号可用的 Gemini 模型</option>{capabilities?.find(entry => entry.agent === "agy")?.models?.map(model => <option key={model.value} value={model.value}>{model.label}</option>)}</select></label> : null}
                <label className="flex flex-col gap-1">独立审查者<select value={reviewer} onChange={(event) => { setReviewer(event.target.value as typeof reviewer); setReviewerModel(""); }} className="min-w-0 w-full rounded-md border border-border bg-background p-1"><option value="default">沿用当前会话（独立 {AGENTS[conversation.agent].name} 会话）</option>{(["claude", "codex", "agy"] as const).map((agent) => <option key={agent} value={agent} disabled={!capabilities?.find((entry) => entry.agent === agent)?.canReview}>{agent === "agy" ? "Antigravity / Gemini" : AGENTS[agent].name}</option>)}</select></label>
                {reviewer === "agy" ? <label className="flex flex-col gap-1">审查模型<select required value={reviewerModel} onChange={event => setReviewerModel(event.target.value)} className="min-w-0 w-full rounded-md border border-border bg-background p-1"><option value="">选择当前账号可用的 Gemini 模型</option>{capabilities?.find(entry => entry.agent === "agy")?.models?.map((model) => <option key={model.value} value={model.value}>{model.label}</option>)}</select></label> : null}
                <p className="text-ui-sm text-foreground-subtle">{capabilities ? capabilities.find((entry) => entry.agent === executor)?.reason : "正在检查 CLI 能力…"}</p>
                <ResearchDraftPanel onPrepared={input => { submittedInput.current = input; }} conversation={conversation} input={{ objective, executor: { agent: executor, ...(executor === "agy" ? { model: executorModel } : executorModel || getDefaultModel(settings, executor) ? { model: executorModel || getDefaultModel(settings, executor) } : {}) }, ...(reviewer !== "default" ? { reviewer: { agent: reviewer, ...(reviewer === "agy" ? { model: reviewerModel } : reviewerModel || getDefaultModel(settings, reviewer) ? { model: reviewerModel || getDefaultModel(settings, reviewer) } : {}) } } : {}) }} onRestored={draft => { setExecutor(draft.params.executor.agent); setExecutorModel(draft.params.executor.model ?? ""); setReviewer(draft.params.reviewer?.agent ?? "default"); setReviewerModel(draft.params.reviewer?.model ?? ""); }} unavailable={attachmentBlocked ?? (checkingCapabilities ? "正在重新核对当前线程及 AI 能力…" : sourceBusy ? "请先完成当前会话回合或消息队列" : executor === "agy" && !executorModel || reviewer === "agy" && !reviewerModel ? "请选择账号可用的 Gemini 模型" : !capabilities?.find(entry => entry.agent === executor)?.canExecute || reviewer !== "default" && !capabilities?.find(entry => entry.agent === reviewer)?.canReview ? "执行或审查 AI 尚未通过能力检查" : undefined)} onStarted={run => acceptRun(run, submittedInput.current)} />
                </>}
              </>}
            </form></details>}
            {runs.length > 1 ? <label className="mb-3 flex items-center gap-3">协作记录<select value={selected?.id ?? ""} onChange={(event) => selectRun(event.target.value)} className="min-w-0 rounded-md border border-border bg-background p-1">{runs.map((run) => <option key={run.id} value={run.id}>{new Date(run.createdAt).toLocaleString()} · {run.experts && run.status === "completed" ? "专家互审与汇总已完成" : RUN_LABELS[run.status]}</option>)}</select></label> : null}
            {selected ? <CollaborationRunView key={selected.id} run={selected} /> : <p className="pb-3 text-foreground-subtle">{requestedId ? "指定记录尚未加载或不属于当前会话；请核对读取错误或重新选择记录。" : "暂无协作记录。"}</p>}
          </div>
        )}
      </SidePanel>
    </div>, portal) : null}
  </>;
}
