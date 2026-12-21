// 项目与最近分栏复用同一会话行，打开、运行状态、子会话折叠和上下文菜单都跟随原会话。
import { presentationTitle } from "@hcode/shared/collaborationPresentation";
import { usePresentationStore } from "../collaboration/presentationStore";
import { ChevronDownIcon, ChevronRightIcon, LoaderIcon, PinIcon, PinOffIcon, SquareTerminalIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { SessionSummary } from "@hcode/shared/types";
import { sessionPinKey } from "@hcode/shared/sessionPins";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu.js";
import { cn } from "@/components/lib/utils.js";
import { TaskTitleOverflowText } from "@/components/TaskTitleOverflowText.js";
import { AgentBadge } from "../AgentBadge";
import { toast } from "@/components/ui/toast.js";
import { hcode, isRemote } from "../bridge";
import { conversationToMarkdown, markdownFileName } from "../exportMarkdown";
import { formatCompactRelativeTime } from "../format";
import { errorMessage, useAppStore } from "../store/appStore";

interface SessionItemProps {
  session: SessionSummary;
  projectName?: string;
  /** 搜索过滤时可传入命中的子会话集合；省略时默认展示 session.childSessions。 */
  childSessions?: SessionSummary[];
  /** 搜索命中子会话时强制展开子列表。 */
  forceExpanded?: boolean;
  /** 作为嵌套子会话渲染，不递归展开下一层。 */
  nested?: boolean;
}

export function SessionItem({ session, projectName, childSessions, forceExpanded = false, nested = false }: SessionItemProps) {
  const entries = usePresentationStore(state => state.entries);
  const displayTitle = presentationTitle(session.title, { agent: session.agent, projectPath: session.projectPath, sessionId: session.id }, entries);
  const openSession = useAppStore((state) => state.openSession);
  const renameSession = useAppStore((state) => state.renameSession);
  const deleteSession = useAppStore((state) => state.deleteSession);
  const setSessionPinned = useAppStore((state) => state.setSessionPinned);
  const pinned = useAppStore((state) => state.settings.pinnedSessions.includes(sessionPinKey(session)));
  const conversation = useAppStore((state) =>
    Object.values(state.conversations).find((conv) => conv.agent === session.agent && conv.sessionId === session.id && conv.projectPath === session.projectPath),
  );
  const isActive = useAppStore(
    (state) => state.activeViewId !== null && state.activeViewId === conversation?.viewId,
  );
  const children = nested ? [] : (childSessions ?? session.childSessions ?? []);
  const hasChildren = children.length > 0;
  const hasActiveChild = useAppStore((state) => {
    if (!hasChildren || !state.activeViewId) return false;
    const active = state.conversations[state.activeViewId];
    if (!active?.sessionId) return false;
    return children.some(
      (child) => child.agent === active.agent && child.id === active.sessionId && child.projectPath === active.projectPath,
    );
  });
  const childBadge = useAppStore((state): "approval" | "running" | null => {
    if (!hasChildren) return null;
    let foundRunning = false;
    for (const child of children) {
      if (child.invocationStatus === "running" || child.invocationStatus === "stopping") {
        foundRunning = true;
      }
      const childConv = Object.values(state.conversations).find(
        (conv) => conv.agent === child.agent && conv.sessionId === child.id && conv.projectPath === child.projectPath,
      );
      if (childConv?.runState === "awaitingApproval") return "approval";
      if (childConv?.runState === "running" || childConv?.backgroundTasks) foundRunning = true;
    }
    return foundRunning ? "running" : null;
  });

  const [renaming, setRenaming] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [childrenExpanded, setChildrenExpanded] = useState(false);

  // 切换到某个子会话时自动展开所属主会话，仍允许用户之后手动收起。
  useEffect(() => {
    if (hasActiveChild) setChildrenExpanded(true);
  }, [hasActiveChild]);

  const childrenOpen = hasChildren && (forceExpanded || childrenExpanded);
  const runState = conversation?.runState;
  const invocationActive = session.invocationStatus === "running" || session.invocationStatus === "stopping";
  const indicator =
    runState === "awaitingApproval"
      ? "approval"
      : runState === "running" || conversation?.backgroundTasks || invocationActive
        ? "running"
        : null;
  // Codex 只能归档；运行中（HCode、跨 AI 委派或终端里）的会话不能删除，否则 CLI 会继续写会话文件
  const deleteLabel = session.agent === "codex" ? "归档" : "删除";
  const deleteDisabled = indicator !== null || session.activeInTerminal === true;

  // 远程视图可能只缓存最近几回合；导出必须显式获取完整历史。
  const exportMarkdown = async (mode: "save" | "copy") => {
    try {
      const rows = conversation?.rows.length && !conversation.earlierRows
        ? conversation.rows
        : (await hcode.invoke("sessions:load", { agent: session.agent, id: session.id, projectPath: session.projectPath }, { complete: true })).rows;
      const markdown = conversationToMarkdown(session, rows);
      if (mode === "copy") {
        await hcode.invoke("app:copyText", markdown);
        toast("已复制为 Markdown");
      } else {
        const path = await hcode.invoke("app:saveText", markdownFileName(session.title), markdown);
        if (path) toast("已导出 Markdown");
      }
    } catch (error) {
      toast(`导出失败：${errorMessage(error)}`, { variant: "warning" });
    }
  };

  return (
    <li className="list-none">
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            role="button"
            data-task-item-key={session.id}
            aria-current={isActive ? "page" : undefined}
            tabIndex={0}
            onClick={() => !renaming && void openSession(session)}
            onKeyDown={(event) => {
              if (event.target !== event.currentTarget || renaming) return;
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                void openSession(session);
              }
            }}
            className={cn(
              "group/task-item flex cursor-pointer items-center gap-2 rounded-lg transition-[background-color,border-color,box-shadow] focus-visible:ring-2 focus-visible:ring-ring",
              nested ? "py-0.5 pl-1.5 pr-1" : "py-1 pl-2.5 pr-1",
              isActive ? "bg-selected" : "hover:bg-surface-hover",
            )}
          >
            <div className="relative flex size-4 shrink-0 items-center justify-center">
              {indicator === "running" ? (
                <LoaderIcon className={cn("animate-spin text-foreground-subtle", nested ? "size-3.5" : "size-4")} />
              ) : indicator === "approval" ? (
                <span className="h-1.5 w-1.5 rounded-full bg-warning" title="等待审批" />
              ) : conversation?.unread ? (
                <span
                  className={cn("h-1.5 w-1.5 rounded-full", conversation.unread === "error" ? "bg-destructive" : "bg-primary")}
                  title={conversation.unread === "error" ? "运行出错，未查看" : "已完成，未查看"}
                />
              ) : session.activeInTerminal ? (
                <span title="正在终端中运行">
                  <SquareTerminalIcon className="size-3.5 text-foreground-subtlest" />
                </span>
              ) : null}
            </div>
            <div className="flex min-w-0 flex-1 flex-col">
              <div className="flex min-w-0 items-center gap-1.5">
                <div className={cn("relative flex min-w-0 flex-1 items-center gap-1.5", nested ? "h-5.5" : "h-6")}>
                  {renaming ? (
                    <RenameInput
                      initial={session.title}
                      onDone={(title) => {
                        setRenaming(false);
                        if (title && title !== session.title) void renameSession(session, title);
                      }}
                    />
                  ) : (
                    <TaskTitleOverflowText className={nested ? "text-ui-sm text-foreground/90" : "text-ui-base text-foreground"}>
                      {displayTitle}
                    </TaskTitleOverflowText>
                  )}
                </div>
                {!renaming ? (
                  <span className="mr-0.5 flex shrink-0 items-center gap-1.5 text-ui-sm text-foreground-subtle">
                    {/* 左侧 16px 槽只放状态（与 ZCode 一致，空闲时留空以体现层级）；折叠开关与 CLI 徽标归入右侧元信息。 */}
                    {hasChildren ? (
                      <button
                        type="button"
                        aria-expanded={childrenOpen}
                        aria-label={childrenOpen ? `收起 ${children.length} 个子会话` : `展开 ${children.length} 个子会话`}
                        title={
                          childBadge === "approval"
                            ? `${children.length} 个子会话（等待审批）`
                            : childBadge === "running"
                              ? `${children.length} 个子会话（运行中）`
                              : `${children.length} 个子会话`
                        }
                        onClick={(event) => {
                          event.stopPropagation();
                          setChildrenExpanded((open) => !open);
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" || event.key === " ") event.stopPropagation();
                        }}
                        className={cn(
                          "inline-flex h-5 shrink-0 items-center gap-0.5 rounded px-1 text-ui-xs tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                          childrenOpen
                            ? "bg-surface-hover text-foreground"
                            : "text-foreground-subtle hover:bg-surface-hover hover:text-foreground",
                        )}
                      >
                        {childrenOpen ? (
                          <ChevronDownIcon className="size-3 shrink-0" aria-hidden="true" />
                        ) : (
                          <ChevronRightIcon className="size-3 shrink-0" aria-hidden="true" />
                        )}
                        <span>{children.length}</span>
                        {childBadge ? (
                          <span
                            className={cn(
                              "ml-0.5 size-1.5 rounded-full",
                              childBadge === "approval" ? "bg-warning" : "bg-primary animate-pulse motion-reduce:animate-none",
                            )}
                            aria-hidden="true"
                          />
                        ) : null}
                      </button>
                    ) : null}
                    {pinned ? (
                      <span title="已置顶" aria-label="已置顶">
                        <PinIcon aria-hidden="true" className="size-3 text-foreground-subtlest" />
                      </span>
                    ) : null}
                    <AgentBadge agent={session.agent} className="opacity-70" />
                    {formatCompactRelativeTime(session.updatedAt)}
                  </span>
                ) : null}
              </div>
              {projectName && !nested && (
                <span className="truncate text-ui-xs text-foreground-subtle" title={session.projectPath}>{projectName}</span>
              )}
            </div>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="min-w-44">
          {isRemote ? <>
            <ContextMenuItem onSelect={() => void hcode.invoke("app:copyText", session.id)}>
              复制会话 ID
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => void exportMarkdown("copy")}>复制为 Markdown</ContextMenuItem>
          </> : <>
          {!nested ? (
            <ContextMenuItem onSelect={() => void setSessionPinned(session, !pinned)}>
              {pinned ? <PinOffIcon /> : <PinIcon />}
              {pinned ? "取消置顶" : "置顶"}
            </ContextMenuItem>
          ) : null}
          <ContextMenuItem onSelect={() => setRenaming(true)}>重命名</ContextMenuItem>
          <ContextMenuItem onSelect={() => void hcode.invoke("app:copyText", session.id)}>
            复制会话 ID
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => void exportMarkdown("save")}>导出为 Markdown…</ContextMenuItem>
          <ContextMenuItem onSelect={() => void exportMarkdown("copy")}>复制为 Markdown</ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem
            onSelect={() => void hcode.invoke("app:openInTerminal", session.projectPath, { agent: session.agent, id: session.id })}
          >
            在终端中继续
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem
            variant="destructive"
            disabled={deleteDisabled}
            onSelect={() => setConfirmingDelete(true)}
          >
            {deleteDisabled ? `${deleteLabel}会话（运行中不可${deleteLabel}）` : `${deleteLabel}会话`}
          </ContextMenuItem>
          </>}
        </ContextMenuContent>
      </ContextMenu>
      {childrenOpen ? (
        <ul
          aria-label={`${displayTitle} 的子会话`}
          className="ml-4 mt-0.5 space-y-0.5 border-l border-border/60 pl-1.5"
        >
          {children.map((child) => (
            <SessionItem key={sessionPinKey(child)} session={child} nested />
          ))}
        </ul>
      ) : null}
      <AlertDialog open={confirmingDelete} onOpenChange={setConfirmingDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{deleteLabel}会话？</AlertDialogTitle>
            <AlertDialogDescription>
              {session.agent === "codex"
                ? `「${session.title}」归档后不再出现在 HCode 与 Codex 的会话列表中。`
                : `「${session.title}」的会话文件将移到废纸篓，可从废纸篓恢复。`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void deleteSession(session)}>
              {deleteLabel}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  );
}

function RenameInput({ initial, onDone }: { initial: string; onDone: (title: string) => void }) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return (
    <input
      ref={ref}
      value={value}
      onChange={(event) => setValue(event.target.value)}
      onClick={(event) => event.stopPropagation()}
      onBlur={() => onDone(value.trim())}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter") onDone(value.trim());
        if (event.key === "Escape") onDone(initial);
      }}
      className="h-6 min-w-0 flex-1 rounded-md border border-input-border-focused bg-input px-1.5 text-ui-base text-foreground outline-none"
    />
  );
}
