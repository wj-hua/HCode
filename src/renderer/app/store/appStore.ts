// HCode 渲染进程主状态：项目、会话列表、打开的对话、审批请求。
import { presentationTitle } from "@hcode/shared/collaborationPresentation";
import type { BackgroundTask } from '@hcode/shared/backgroundTasks';
import { usePresentationStore } from "../collaboration/presentationStore";
import { arrayMove } from "@dnd-kit/sortable";
import { create } from "zustand";
import type {
  AgentKind,
  CodexSpeed,
  AgentStatus,
  ModelOption,
  ChatRunState,
  ChatUsage,
  ConversationRow,
  FileInput,
  ForkMode,
  ChatSteerParams,
  ImageInput,
  NotificationEvent,
  PermissionDecision,
  PermissionMode,
  PermissionRequestEvent,
  PersistedTabItem,
  PersistedTabsState,
  Project,
  SessionSummary,
  SessionLoadResult,
  Settings,
  SettingsPatch,
} from "@hcode/shared/types";
import { DEFAULT_SETTINGS, getDefaultModel } from "@hcode/shared/types";
import { agyContextUsage, agyContextWindowTokens, normalizeAgyModelSelection } from "@hcode/shared/agyModels";
import { sessionPinKey } from "@hcode/shared/sessionPins";
import { flattenSessionHierarchy } from "@hcode/shared/sessionHierarchy";
import { encodeAsyncReply, pendingAsyncQuestions } from "@hcode/shared/codexAsyncQuestions";
import { AGENT_KINDS, AGENTS } from "@hcode/shared/agents";
import { toast } from "@/components/ui/toast.js";
import { hcode, isRemote } from "../bridge";
import type { RemoteSubmitProgress } from "../remoteBridge";
import type { InvokeMap } from "@hcode/shared/ipc";

type ProgressCapableBridge = typeof hcode & {
  invokeWithProgress?: <K extends "chat:send" | "chat:steer">(
    channel: K,
    args: InvokeMap[K][0],
    onProgress: (progress: RemoteSubmitProgress) => void,
    signal?: AbortSignal,
  ) => Promise<InvokeMap[K][1]>;
  resources?: unknown;
};
import { playNotificationSound } from "../notificationSound";
import { drafts, fileDrafts, imageDrafts } from "../composer/drafts";
import { IMAGE_ONLY_ANSWER } from "../composer/imageInput";
import { usePromptSuggestionStore } from '../composer/promptSuggestionStore';
import { discardPersisted, loadQueue, saveQueue } from "../composer/persist";
import { useUiStore } from "./uiStore";
import { selectConversationWorkspace } from "./conversationWorkspaceActions";
import { sessionViews } from "./sessionViewSync";
import { createCodexHistorySync, refreshConversation, refreshSessionList } from "./refreshActions";
import { loadRemoteHistory, mergeHistoryRows } from "./remoteHistoryActions";
import { openExternalSessionRequest, openSessionLink, takeSessionLink } from "./sessionLinkActions";
import { restoreMessageAttachments } from "./messageAttachments";
import { canSteer, steerConversation } from "./turnSteerActions";
import { isTurnStartInput } from "@hcode/shared/conversationTurns";
import { isNarrowRemote } from "../remote/useNarrowRemote";
import { clearConversationScroll } from "../conversation/useConversationScroll";
import {
  computeBatchCloseTargets,
  deriveOrderedTabs,
  isBlankDefaultDraft,
  isTabBusy,
  persistedTabKey,
  pushTabHistory,
  reorderTabsWithinGroup,
  sanitizePersistedTabs,
  selectNextActiveTab,
  tabKeyOf,
  togglePinnedOrder,
  type BatchCloseMode,
} from "./tabModel";
import { installTabPersistence } from "./tabPersistence";

/** 运行中输入、等本轮结束后自动发送的消息。 */
export interface QueuedMessage {
  id: string;
  text: string;
  images: ImageInput[];
  files: FileInput[];
  /** 远程插话携带图片时的实时上传进度（仅在 steering 阶段使用）。 */
  uploadProgress?: RemoteSubmitProgress;
}

/** 远程发送带图片消息时的上传进度状态。 */
export interface SendingUploadState extends RemoteSubmitProgress {
  imageCount: number;
  fileCount: number;
}

export interface Conversation {
  viewId: string;
  agent: AgentKind;
  projectPath: string;
  /** Claude 会话 id：历史会话一开始就有，新会话在首轮 init 后获得。 */
  sessionId?: string;
  /** 主进程中活动会话的 key（首次发送时生成）。 */
  sessionKey?: string;
  title?: string;
  rows: ConversationRow[];
  loading: boolean;
  /** 重启恢复的懒加载占位标签：尚未拉取消息行，首次激活时触发加载。 */
  deferredLoad?: boolean;
  loadError?: string;
  refreshing?: boolean;
  refreshError?: string;
  refreshRequest?: symbol;
  earlierRows?: SessionLoadResult["earlierRows"];
  earlierRowsLoading?: boolean;
  earlierRowsError?: string;
  historyRequest?: symbol;
  runState: ChatRunState;
  /** 回合结束后仍在运行的原生后台任务数。 */
  backgroundTasks?: number;
  backgroundTaskDetails?: BackgroundTask[];
  /** 当前轮开始运行的时间；空闲或出错时为 undefined。 */
  runStartedAt?: number;
  /** 后台完成 / 出错后还没查看：会话在侧边栏显示未读点，看过后清除。 */
  unread?: "done" | "error";
  error?: string;
  permissionMode: PermissionMode;
  nativePermission?: string;
  /** 用户选择的模型（空串 = CLI 默认）。 */
  model: string;
  /** Claude 实际使用的模型 id（来自 init）。 */
  activeModel?: string;
  usage?: ChatUsage;
  /** 用户选择的思考强度（空串 = CLI 默认）；当前模型不支持时不发送。 */
  effort: string;
  codexSpeed: CodexSpeed;
  queue: QueuedMessage[];
  /** 已提交插话、等待主进程确认投递的消息；未投递时回到 queue。 */
  steering?: QueuedMessage[];
  /** 远程端正在上传图片并提交消息时的实时进度。 */
  sendingUpload?: SendingUploadState;
  /** RPC 返回和原生 userMessage 回显之间也须防止重复提交；dismissed 是用户在本窗口关闭的提问，不通知 Codex。 */
  asyncAnswerStates?: Record<string, "sending" | "sent" | "dismissed">;
  /** 队列暂停原因：用户停止或本轮出错后不再自动发送，等用户点「继续」。 */
  queuePaused?: "stopped" | "error";
  /** 多 CLI 对比：同一组会话共用同一个 id，界面并排显示。 */
  compareId?: string;
}

export type SettingsTab = "general" | "agents" | "api" | "gworkloop" | "memory" | "notifications" | "extensions" | "shortcuts" | "remote";
export interface AppState {
  ready: boolean;
  settings: Settings;
  agentStatuses: AgentStatus[] | null;
  models: Partial<Record<AgentKind, ModelOption[]>>;
  modelsLoading: Partial<Record<AgentKind, boolean>>;
  modelErrors: Partial<Record<AgentKind, string | undefined>>;
  projects: Project[];
  sessions: Record<string, SessionSummary[]>;
  sessionListRefreshing: boolean;
  sessionErrors: Record<string, string | undefined>;
  conversationWorkspacePending: boolean;
  expanded: Record<string, boolean>;
  search: string;
  conversations: Record<string, Conversation>;
  activeViewId: string | null;
  tabOrder: string[];
  pinnedTabKeys: string[];
  tabHistory: string[];
  lastCompareViewIds: Record<string, string>;
  pendingRestoreTabs: PersistedTabsState | null;
  tabsPersistPaused: boolean;
  permissions: Record<string, PermissionRequestEvent>;
  sidebarCollapsed: boolean;
  settingsOpen: boolean;
  remoteProjectDialogOpen: boolean;
  setRemoteProjectDialogOpen(open: boolean): void;
  settingsTab: SettingsTab;
  fullscreen: boolean;
  /** 编辑重发：待写入某个会话输入框的内容，输入框挂载后取走。 */
  composerPrefill: { viewId: string; append?: boolean; text: string; images: ImageInput[]; files: FileInput[] } | null;

  init(): Promise<void>;
  refreshAgentStatuses(): Promise<void>;
  refreshProjects(): Promise<void>;
  refreshSessionList(): Promise<void>;
  refreshConversation(viewId: string): Promise<void>;
  loadSessions(projectPath: string): Promise<void>;
  toggleProject(projectPath: string, expanded?: boolean): void;
  setSearch(search: string): void;
  openSession(summary: SessionSummary, complete?: boolean): Promise<void>;
  loadEarlierHistory(viewId: string): Promise<void>;
  newChat(projectPath: string, agent?: AgentKind, options?: { forceNew?: boolean }): void;
  /** 选择非项目目录；newDraft 为 true 时从独立入口新建，而不迁移当前草稿。 */
  workOutsideProject(newDraft?: boolean): Promise<void>;
  /** 草稿会话（还没发送过）切换使用的 CLI。 */
  setDraftAgent(agent: AgentKind): void;
  /** 草稿会话切换工作目录。 */
  setDraftProject(projectPath: string): void;
  loadModels(agent: AgentKind, refresh?: boolean): Promise<void>;
  send(text: string, images?: ImageInput[], files?: FileInput[], signal?: AbortSignal): Promise<boolean>;
  /** 把消息发给当前会话所在对比组的每个 CLI；正在运行的加入其队列。 */
  sendGroup(text: string, images: ImageInput[], files: FileInput[], signal?: AbortSignal): Promise<boolean>;
  /** 运行中把消息加入当前会话的队列。 */
  enqueue(text: string, images: ImageInput[], files: FileInput[]): void;
  /** 运行中插话进当前回合；当前会话不能插话时加入队列。 */
  steer(text: string, images: ImageInput[], files: FileInput[]): void;
  /** 把一条排队消息立即插话进当前回合。 */
  steerQueued(id: string): void;
  /** 文字和图片至少一项；未送达时抛出原因并保留问题。 */
  answerAsyncQuestion(viewId: string, id: string, answer: string, images?: ImageInput[]): Promise<void>;
  /** 只收起提问卡片，不向 Codex 发送内容；正在发送或已送达的回答不受影响。 */
  dismissAsyncQuestion(viewId: string, id: string): void;
  removeQueued(id: string): void;
  /** 取消暂停，空闲时立即发送队首。 */
  resumeQueue(): void;
  interrupt(): Promise<void>;
  setPermissionMode(mode: PermissionMode): Promise<boolean>;
  setModel(model: string): Promise<void>;
  /** 思考强度随下一次发送生效，并记为该 CLI 新会话的默认值。 */
  setEffort(effort: string): Promise<void>;
  setCodexSpeed(speed: CodexSpeed): Promise<void>;
  respondPermission(interactionId: string, decision: PermissionDecision): Promise<void>;
  /** 回答对话内提问并附图。答案和图片一起提交；图片未投递时进入待发送队列并提示原因。 */
  answerWithImages(sessionKey: string, answer: NonNullable<ChatSteerParams["answer"]>, text: string, images: ImageInput[]): Promise<void>;
  addProject(): Promise<void>;
  setProjectPinned(path: string, pinned: boolean): Promise<void>;
  removeProject(path: string): Promise<void>;
  /** 拖动排序：把 activePath 移到 overPath 所在位置。 */
  reorderProjects(activePath: string, overPath: string): Promise<void>;
  renameSession(summary: SessionSummary, title: string): Promise<void>;
  setSessionPinned(summary: SessionSummary, pinned: boolean): Promise<void>;
  /** 删除会话（Codex 为归档），并关闭已打开的对话视图。 */
  deleteSession(summary: SessionSummary): Promise<void>;
  /** 从当前会话的某条用户消息分叉出新会话并打开；回退时把这条消息放回新会话的输入框。 */
  forkFromMessage(rowId: number, mode: ForkMode): Promise<void>;
  /** 把某条用户消息原样再发一次（同一会话，作为新一轮）。 */
  retryMessage(rowId: number): Promise<void>;
  /** 把某条用户消息放回当前会话的输入框，修改后作为新消息发送。 */
  editMessage(rowId: number): void;
  updateSettings(patch: SettingsPatch): Promise<void>;
  setSidebarCollapsed(collapsed: boolean): void;
  setSettingsOpen(open: boolean, tab?: SettingsTab): void;
  /** 关闭当前视图；会话记录仍保留在项目列表中。 */
  closeActiveView(): Promise<void>;
  closeView(viewId: string): Promise<boolean>;
  closeTab(tabKey: string, options?: { allowPinned?: boolean }): Promise<boolean>;
  closeOtherTabs(tabKey: string): Promise<{ closed: number; skippedRunning: number }>;
  closeAllTabs(): Promise<{ closed: number; skippedRunning: number }>;
  closeTabsToLeft(tabKey: string): Promise<{ closed: number; skippedRunning: number }>;
  closeTabsToRight(tabKey: string): Promise<{ closed: number; skippedRunning: number }>;
  toggleTabPinned(tabKey: string): void;
  reorderTabs(activeKey: string, overKey: string): void;
  activateView(viewId: string): void;
  activateTab(tabKey: string): void;
  restorePendingTabs(): Promise<void>;
  dismissPendingRestoreTabs(): void;
  /** 窗口聚焦时，把当前查看的会话（含对比组）标为已读。 */
  markViewed(): void;
}

/** 模型支持的思考强度档位；模型列表还没拉到或模型不支持时为空。 */
export function modelEfforts(models: readonly ModelOption[], model: string): string[] {
  return models.find((item) => item.value === model)?.efforts ?? [];
}

function resolveModelSelection(
  agent: AgentKind,
  models: readonly ModelOption[] | undefined,
  model: string,
  effort: string,
): { model: string; effort: string } {
  return agent === "agy" && models ? normalizeAgyModelSelection(models, model, effort) : { model, effort };
}

const NOTIFY_STATUS: Record<NotificationEvent, string> = {
  start: "开始执行",
  done: "任务已完成",
  error: "运行出错",
  approval: "等待审批",
};

export function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  // ipcRenderer.invoke 的错误带有 "Error invoking remote method 'x': Error: " 前缀
  return raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

/** 最后一条助手回复的首行，作为通知正文。 */
function lastAssistantText(rows: readonly ConversationRow[]): string {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (row.kind !== "assistantText") continue;
    const line = row.text.split("\n").map((item) => item.trim()).find(Boolean);
    if (line) return line;
  }
  return "";
}

/** 会话标题：已有标题优先，否则取首条用户消息的首行。 */
export function conversationTitle(conv: Conversation): string {
  const first = conv.rows.find((row) => row.kind === "userInput");
  const line = first?.kind === "userInput" ? first.text.split("\n").map((item) => item.trim()).find(Boolean) : undefined;
  return presentationTitle(conv.title ?? line ?? "新会话", conv, usePresentationStore.getState().entries, conv.title === undefined);
}

/** 已打开会话的占位摘要：标题取首条用户消息。 */
function liveSummary(conv: Conversation & { sessionId: string }): SessionSummary {
  const title = conversationTitle(conv);
  const now = Date.now();
  return {
    id: conv.sessionId,
    agent: conv.agent,
    projectPath: conv.projectPath,
    title: title.length > 80 ? `${title.slice(0, 80)}…` : title,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * CLI 历史索引可能滞后；保留本端已打开会话的占位，避免刷新时丢失侧栏入口。
 * 跨端的新会话由主进程列表统一补入，不依赖本端是否打开过。
 */
function withLiveSessions(
  list: SessionSummary[],
  projectPath: string,
  conversations: Record<string, Conversation>,
): SessionSummary[] {
  const keys = new Set(flattenSessionHierarchy(list).map((item) => sessionPinKey(item)));
  const live = Object.values(conversations)
    .filter((conv): conv is Conversation & { sessionId: string } =>
      conv.projectPath === projectPath && Boolean(conv.sessionId) && !keys.has(sessionPinKey({ agent: conv.agent, id: conv.sessionId! })))
    .map(liveSummary);
  return live.length ? [...live, ...list].sort((a, b) => b.updatedAt - a.updatedAt) : list;
}

/** 未建立实时进程的 agy 历史会话在切换模型时，同步按新模型刷新上下文窗口上限。 */
function withAgyModelUsage(agent: AgentKind, usage: ChatUsage | undefined, model: string): ChatUsage | undefined {
  if (agent !== "agy" || !model || !usage?.contextUsedTokens) return usage;
  const next = agyContextUsage(usage.contextUsedTokens, agyContextWindowTokens(model));
  return next ? { ...usage, ...next } : usage;
}

/** 项目里最近更新的会话所用的 CLI；没有会话记录时返回 undefined。 */
function lastProjectAgent(list: SessionSummary[] | undefined): AgentKind | undefined {
  return list?.reduce<SessionSummary | undefined>((latest, item) => !latest || item.updatedAt > latest.updatedAt ? item : latest, undefined)?.agent;
}

let draftSeq = 0;

export const useAppStore = create<AppState>((set, get) => {
  const manualModelViews = new Set<string>();
  // 连续置顶不同会话时逐次读取最新设置，避免后一次补丁覆盖前一次。
  let pinUpdate = Promise.resolve();
  const patchConversation = (viewId: string, patch: Partial<Conversation>) =>
    set((state) => {
      const current = state.conversations[viewId];
      if (!current) return state;
      return { conversations: { ...state.conversations, [viewId]: { ...current, ...patch } } };
    });
  const availableDraftAgent = (preferred: AgentKind): AgentKind => {
    const { agentStatuses, settings } = get();
    if (!agentStatuses?.some((status) => status.kind === preferred && !status.found)) return preferred;
    const installed = agentStatuses.filter((status) => status.found);
    return installed.find((status) => status.kind === settings.defaultAgent)?.kind ?? installed[0]?.kind ?? preferred;
  };
  const switchDraftAgent = (viewId: string, preferred: AgentKind) => {
    const conv = get().conversations[viewId];
    const agent = availableDraftAgent(preferred);
    if (!conv || conv.sessionKey || conv.sessionId || conv.compareId || conv.agent === agent) return;
    const { settings, models } = get();
    const selection = resolveModelSelection(agent, models[agent], getDefaultModel(settings, agent), settings.defaultEfforts[agent]);
    patchConversation(viewId, {
      agent,
      permissionMode: settings.defaultPermissionModes[agent],
      model: selection.model,
      effort: selection.effort,
      codexSpeed: settings.codexSpeed,
      activeModel: undefined,
    });
    void get().loadModels(agent);
  };

  const codexHistory = createCodexHistorySync(get);
  const patchHistory = (viewId: string, patch: Partial<Conversation>) => {
    const key = get().conversations[viewId]?.sessionKey;
    if (key && patch.rows) sessionViews.rememberHistory(key, patch.rows, patch.earlierRows);
    patchConversation(viewId, patch);
  };

  const findBySessionKey = (sessionKey: string): Conversation | undefined =>
    Object.values(get().conversations).find((conv) => conv.sessionKey === sessionKey);

  const activeConversation = (): Conversation | undefined => {
    const { activeViewId, conversations } = get();
    return activeViewId ? conversations[activeViewId] : undefined;
  };

  const draftConversation = (viewId: string, projectPath: string, agent: AgentKind): Conversation => {
    const { settings, models } = get();
    const selection = resolveModelSelection(agent, models[agent], getDefaultModel(settings, agent), settings.defaultEfforts[agent]);
    return {
      viewId,
      agent,
      projectPath,
      rows: [],
      loading: false,
      runState: "idle",
      permissionMode: settings.defaultPermissionModes[agent],
      model: selection.model,
      effort: selection.effort,
      codexSpeed: settings.codexSpeed,
      queue: [],
    };
  };

  /** 当前会话所在的对比组（没有对比组时只有它自己）。 */
  const groupOf = (conv: Conversation): Conversation[] =>
    conv.compareId
      ? Object.values(get().conversations).filter((item) => item.compareId === conv.compareId)
      : [conv];

  const enqueueConversation = (viewId: string, text: string, images: ImageInput[], files: FileInput[]) => {
    const conv = get().conversations[viewId];
    if (!conv || (!text.trim() && images.length === 0 && files.length === 0)) return;
    patchConversation(viewId, { queue: [...conv.queue, { id: crypto.randomUUID(), text, images, files }] });
  };

  /** 开始执行时在前台只播放提示音；后台发系统通知，点击后回到该会话。 */
  const notify = async (conv: Conversation, event: NotificationEvent, body: string) => {
    const { settings } = get();
    if (!settings.notifyOnFinish) return;
    if (document.hasFocus()) {
      if (event === "start") void playNotificationSound(settings, event);
      return;
    }
    const summary = conv.sessionId
      ? get().sessions[conv.projectPath]?.find((item) => item.id === conv.sessionId)
      : undefined;
    const title = summary?.title ?? conv.title ?? conv.projectPath.split("/").filter(Boolean).at(-1) ?? "HCode";
    const silent = await playNotificationSound(settings, event);
    const notification = new Notification(`${AGENTS[conv.agent].name} ${NOTIFY_STATUS[event]}`, {
      body: `${title}\n${body}`.slice(0, 200),
      silent,
    });
    notification.onclick = () => {
      if (get().conversations[conv.viewId]) get().activateView(conv.viewId);
      void hcode.invoke("app:focusWindow");
    };
  };

  const sendConversation = async (
    viewId: string,
    text: string,
    images: ImageInput[],
    files: FileInput[],
    signal?: AbortSignal,
  ): Promise<boolean> => {
    const conv = get().conversations[viewId];
    if (!conv || (!text.trim() && images.length === 0 && files.length === 0)) return false;
    if (!conv.projectPath) {
      toast("请先选择项目或重试打开对话目录", { variant: "warning" });
      return false;
    }
    const sessionKey = conv.sessionKey ?? crypto.randomUUID();
    const resumeSessionId = !conv.sessionKey || conv.agent === "dsh" || conv.agent === "api" ? conv.sessionId : undefined;
    const models = get().models[conv.agent] ?? AGENTS[conv.agent].models;
    const selection = resolveModelSelection(conv.agent, models, conv.model, conv.effort);
    const effort = modelEfforts(models, selection.model).includes(selection.effort) ? selection.effort : "";
    const params = {
      agent: conv.agent,
      sessionKey,
      ...(resumeSessionId ? { resumeSessionId } : {}),
      projectPath: conv.projectPath,
      text,
      ...(images.length ? { images } : {}),
      ...(files.length ? { files } : {}),
      permissionMode: conv.permissionMode,
      ...(selection.model ? { model: selection.model } : {}),
      ...(effort ? { effort } : {}),
      ...(conv.agent === "codex" ? { codexSpeed: conv.codexSpeed } : {}),
    };
    const progressBridge = hcode as ProgressCapableBridge;
    const trackUpload = Boolean(progressBridge.invokeWithProgress && images.length > 0);
    if (trackUpload) {
      const estimatedTotal = images.reduce(
        (sum, image) => sum + image.data.length + image.mimeType.length + (image.name?.length ?? 0) + 32,
        0,
      );
      // 远程端上传图片可能持续数秒，上传未完成前保持当前运行态，避免按钮过早切为“停止”而输入框卡住。
      patchConversation(conv.viewId, {
        error: undefined,
        sendingUpload: {
          phase: progressBridge.resources ? "connecting" : "uploading",
          route: progressBridge.resources ? "direct" : "cloud",
          loaded: 0,
          total: estimatedTotal,
          cancellable: true,
          imageCount: images.length,
          fileCount: files.length,
        },
      });
    } else {
      patchConversation(conv.viewId, {
        sessionKey,
        runState: "running",
        runStartedAt: conv.runStartedAt ?? Date.now(),
        error: undefined,
        // 队列已清空时，上次停止 / 出错留下的暂停状态没有意义
        ...(conv.queue.length === 0 ? { queuePaused: undefined } : {}),
      });
    }
    try {
      if (trackUpload) {
        await progressBridge.invokeWithProgress!(
          "chat:send",
          [params],
          (progress) => {
            patchConversation(conv.viewId, {
              sendingUpload: { ...progress, imageCount: images.length, fileCount: files.length },
            });
          },
          signal,
        );
        patchConversation(conv.viewId, {
          sessionKey,
          runState: "running",
          runStartedAt: conv.runStartedAt ?? Date.now(),
          sendingUpload: undefined,
          error: undefined,
          ...(conv.queue.length === 0 ? { queuePaused: undefined } : {}),
        });
      } else {
        await hcode.invoke("chat:send", params);
      }
      void notify(conv, "start", "任务正在执行");
      return true;
    } catch (error) {
      const cancelled = signal?.aborted || (error instanceof DOMException && error.name === "AbortError");
      if (trackUpload && cancelled) {
        patchConversation(conv.viewId, { sendingUpload: undefined });
        return false;
      }
      const message = errorMessage(error);
      patchConversation(conv.viewId, {
        sendingUpload: undefined,
        runState: "error",
        error: message,
        // 主进程没建起会话时丢掉 key，下次发送重新创建
        ...(conv.sessionKey ? {} : { sessionKey: undefined }),
      });
      toast(message, { variant: "warning" });
      return false;
    }
  };

  /** 未投递的插话追加回队列；会话已空闲且队列未暂停时立即补发。 */
  const returnToQueue = (viewId: string, message: QueuedMessage) => {
    const conv = get().conversations[viewId];
    if (!conv) return;
    patchConversation(viewId, { queue: [...conv.queue, message] });
    drainQueue(viewId);
  };

  /** 会话空闲且队列未暂停时发送队首；发送失败则放回队首并暂停。 */
  const drainQueue = (viewId: string) => {
    const conv = get().conversations[viewId];
    const next = conv?.queue[0];
    if (!conv || !next || conv.queuePaused || conv.runState !== "idle") return;
    patchConversation(viewId, { queue: conv.queue.slice(1) });
    void sendConversation(viewId, next.text, next.images, next.files).then((sent) => {
      const current = get().conversations[viewId];
      if (!sent && current) patchConversation(viewId, { queue: [next, ...current.queue], queuePaused: "error" });
    });
  };

  const subscribeEvents = () => {
    hcode.on("projects:externalPathsAvailable", () => {
      if (get().ready) void openExternalProjects();
    });
    hcode.on("sessions:externalRequestsAvailable", () => {
      if (get().ready) void openExternalSessions();
    });
    hcode.on('chat:promptSuggestion', event => usePromptSuggestionStore.getState().accept(event));
    hcode.on("chat:rows", (event) => {
      const { sessionKey } = event;
      const history = sessionViews.captureRows(event);
      const conv = findBySessionKey(sessionKey);
      if (!conv) return;
      patchConversation(conv.viewId, { ...history, loading: false, deferredLoad: false, loadError: undefined });
    });
    hcode.on("chat:state", (event) => {
      const liveState = sessionViews.captureState(event);
      const conv = sessionViews.match(liveState, get().conversations);
      if (!conv) return;
      const attached = conv.sessionKey !== event.sessionKey && liveState.sessionId
        ? sessionViews.viewPatch({ ...liveState, id: liveState.sessionId }) : undefined;
      const wasBusy = conv.runState === "running" || conv.runState === "awaitingApproval";
      const willContinue = conv.queue.length > 0 && !conv.queuePaused;
      const finished = wasBusy && (event.state === "error" || (event.state === "idle" && !willContinue));
      // 正在查看（窗口聚焦且是当前视图或同一对比组）时不算未读
      const active = get().activeViewId ? get().conversations[get().activeViewId!] : undefined;
      const viewed = document.hasFocus() && !!active && (active.viewId === conv.viewId || (!!conv.compareId && active.compareId === conv.compareId));
      const shouldNotifyTurn = !event.subSession || get().settings.notifySubSessions;
      if (wasBusy && event.state === "error") {
        if (shouldNotifyTurn) void notify(conv, "error", event.error ?? "未知错误");
      } else if (wasBusy && event.state === "idle" && !willContinue) {
        if (shouldNotifyTurn) void notify(conv, "done", lastAssistantText(conv.rows));
      }
      patchConversation(conv.viewId, {
        ...attached,
        ...(attached?.rows ? { deferredLoad: false } : {}),
        runState: event.state,
        backgroundTasks: event.backgroundTasks,
        backgroundTaskDetails: event.backgroundTaskDetails,
        runStartedAt: event.state === "running" || event.state === "awaitingApproval" || event.backgroundTasks ? attached?.runStartedAt ?? conv.runStartedAt ?? Date.now() : undefined,
        error: event.error,
        permissionMode: event.permissionMode,
        nativePermission: event.nativePermission,
        ...(event.sessionId ? { sessionId: event.sessionId } : {}),
        ...(event.model ? { activeModel: event.model } : {}),
        ...(liveState.usage ? { usage: liveState.usage } : {}),
        ...(event.state === "error" ? { queuePaused: "error" as const } : {}),
        ...(finished && !viewed ? { unread: event.state === "error" ? ("error" as const) : ("done" as const) } : {}),
        ...(event.state === "running" ? { unread: undefined } : {}),
      });
      // 新会话拿到 id 时立即出现在侧栏，不等 CLI 写索引
      if (event.sessionId && !conv.sessionId) {
        set((state) => {
          const list = state.sessions[conv.projectPath];
          if (!list) return state;
          return { sessions: { ...state.sessions, [conv.projectPath]: withLiveSessions(list, conv.projectPath, state.conversations) } };
        });
      }
      if (wasBusy && event.state === "idle") drainQueue(conv.viewId);
    });
    hcode.on("permission:requested", (event) => {
      const conv = findBySessionKey(event.sessionKey);
      if (conv) void notify(conv, "approval", event.title ?? event.toolName);
      set((state) => ({ permissions: { ...state.permissions, [event.interactionId]: event } }));
    });
    hcode.on("permission:resolved", ({ interactionId }) => {
      set((state) => {
        const { [interactionId]: _removed, ...rest } = state.permissions;
        return { permissions: rest };
      });
    });
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const changedThreads = new Set<string>();
    hcode.on("sessions:indexChanged", ({ codexThreadIds }) => {
      for (const id of codexThreadIds ?? []) changedThreads.add(id);
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        if (changedThreads.size) {
          codexHistory.changed(changedThreads);
          changedThreads.clear();
        }
        void get().refreshProjects();
        for (const [path, expanded] of Object.entries(get().expanded)) {
          if (expanded) void get().loadSessions(path);
        }
      }, 200);
    });
    hcode.on("window:fullscreen", ({ fullscreen }) => set({ fullscreen }));
    hcode.on("floating:openView", ({ viewId }) => get().activateView(viewId));
  };

  const openExternalProjects = async () => {
    const paths = await hcode.invoke("projects:takeExternalPaths");
    for (const path of paths) {
      try {
        const project = await hcode.invoke("projects:addPath", path, false);
        await get().refreshProjects();
        get().toggleProject(project.path, true);
        const conv = activeConversation();
        if (conv && !conv.sessionKey && !conv.sessionId && !conv.compareId) get().setDraftProject(project.path);
        else get().newChat(project.path);
      } catch (error) {
        toast(`打开文件夹失败：${errorMessage(error)}`, { variant: "warning" });
      }
    }
  };

  const openExternalSessions = async () => {
    const requests = await hcode.invoke("sessions:takeExternalRequests");
    for (const request of requests) {
      try {
        await openExternalSessionRequest(get, request);
      } catch (error) {
        toast(`打开外部会话失败：${errorMessage(error)}`, { variant: "warning" });
      }
    }
  };

  const orderedTabs = (state = get()) =>
    deriveOrderedTabs(state.conversations, state.tabOrder, state.pinnedTabKeys, state.lastCompareViewIds);

  const loadConversationHistory = async (
    viewId: string,
    identity: { agent: AgentKind; id: string; projectPath: string },
    complete = false,
  ): Promise<void> => {
    const live = sessionViews.viewPatch(identity);
    if (live?.rows) {
      patchConversation(viewId, { ...live, deferredLoad: false, loading: false, loadError: undefined });
      if (complete && isRemote && live.earlierRows) await loadRemoteHistory(viewId, get, patchHistory, true);
      return;
    }
    const liveModel = live?.activeModel;
    const currentLoad = sessionViews.beginHistoryLoad(viewId);
    // 先绑定本地身份，再从同一订阅读取历史和实时事件，避免两次快照之间漏掉新回合。
    const ref = { agent: identity.agent, id: identity.id, projectPath: identity.projectPath };
    const observeKey = identity.agent === "dsh" && !get().conversations[viewId]?.sessionKey ? crypto.randomUUID() : undefined;
    if (observeKey) patchConversation(viewId, { sessionKey: observeKey });
    try {
      const result = observeKey
        ? await hcode.invoke("harness:observe", ref, observeKey, complete)
        : await hcode.invoke("sessions:load", ref, ...(complete ? [{ complete: true } as const] : []));
      const latest = sessionViews.viewPatch(identity);
      const current = get().conversations[viewId];
      const sessionModel = latest?.activeModel ?? result.model;
      let modelPatch: Partial<Conversation> = {};
      if (!manualModelViews.has(viewId) && sessionModel) {
        if (!liveModel) {
          const next = resolveModelSelection(identity.agent, get().models[identity.agent], sessionModel, latest?.activeModel ? "" : (result.effort ?? ""));
          modelPatch = { model: next.model, effort: next.effort, ...(latest?.activeModel ? {} : { activeModel: sessionModel }) };
        } else if (!current?.effort && result.effort && (!result.model || result.model === liveModel)) {
          modelPatch = { effort: result.effort };
        }
      }
      const currentModel = modelPatch.model ?? current?.model ?? "";
      if (currentLoad()) {
        patchHistory(viewId, {
          ...(result.summary?.title ? { title: result.summary.title } : {}),
          usage: withAgyModelUsage(identity.agent, result.usage, currentModel),
          ...modelPatch,
          ...latest,
          rows: complete ? mergeHistoryRows(result.rows, latest?.rows ?? []) : latest?.rows ?? result.rows,
          earlierRows: complete ? undefined : latest?.rows ? latest.earlierRows : result.earlierRows,
          loading: false,
          deferredLoad: false,
          loadError: undefined,
        });
      }
    } catch (error) {
      if (!currentLoad()) return;
      if (observeKey && get().conversations[viewId]?.sessionKey === observeKey) patchConversation(viewId, { sessionKey: undefined });
      const latest = sessionViews.viewPatch(identity);
      patchConversation(viewId, { ...latest, loading: false, deferredLoad: false, loadError: latest?.rows ? undefined : errorMessage(error) });
    } finally {
      if (currentLoad()) sessionViews.cancelHistoryLoad(viewId);
      codexHistory.flush(viewId);
    }
  };

  const triggerDeferredLoadIfNeeded = (viewId: string | null) => {
    if (!viewId) return;
    const conv = get().conversations[viewId];
    if (!conv || !conv.deferredLoad || !conv.sessionId) return;
    patchConversation(viewId, { deferredLoad: false, loading: true, loadError: undefined });
    void loadConversationHistory(viewId, { agent: conv.agent, id: conv.sessionId, projectPath: conv.projectPath });
  };

  const maybeClearPendingRestore = () => {
    const { pendingRestoreTabs, conversations } = get();
    if (!pendingRestoreTabs) return;
    const opened = new Set(
      Object.values(conversations)
        .filter((conv) => Boolean(conv.sessionId))
        .map((conv) => persistedTabKey({ agent: conv.agent, projectPath: conv.projectPath, sessionId: conv.sessionId! })),
    );
    const allOpened = pendingRestoreTabs.items.every((item) => opened.has(persistedTabKey(item)));
    if (allOpened) {
      set({ pendingRestoreTabs: null, tabsPersistPaused: false });
    }
  };

  const createDeferredConversation = (
    item: PersistedTabItem,
    occupiedViewIds: Set<string>,
  ): Conversation => {
    const { settings, models } = get();
    let viewId = item.sessionId;
    if (occupiedViewIds.has(viewId)) {
      viewId = `${item.agent}:${item.sessionId}`;
      let suffix = 1;
      while (occupiedViewIds.has(viewId)) {
        viewId = `${item.agent}:${item.sessionId}:${++suffix}`;
      }
    }
    occupiedViewIds.add(viewId);
    manualModelViews.delete(viewId);
    const queue = loadQueue(item.sessionId);
    const live = sessionViews.viewPatch({ agent: item.agent, id: item.sessionId, projectPath: item.projectPath });
    const liveModel = live?.activeModel;
    const selection = liveModel
      ? resolveModelSelection(item.agent, models[item.agent], liveModel, "")
      : resolveModelSelection(item.agent, models[item.agent], getDefaultModel(settings, item.agent), settings.defaultEfforts[item.agent]);
    return {
      viewId,
      agent: item.agent,
      projectPath: item.projectPath,
      sessionId: item.sessionId,
      title: item.title,
      rows: [],
      loading: false,
      deferredLoad: !live?.rows,
      runState: "idle",
      permissionMode: settings.defaultPermissionModes[item.agent],
      model: selection.model,
      effort: selection.effort,
      codexSpeed: settings.codexSpeed,
      queue,
      ...(queue.length ? { queuePaused: "stopped" as const } : {}),
      ...live,
    };
  };

  const hasDraftContent = (viewId: string): boolean =>
    Boolean(
      drafts.get(viewId)?.trim()
      || imageDrafts.get(viewId)?.length
      || fileDrafts.get(viewId)?.length,
    );

  const isReplaceableBlankDraft = (state: AppState, conv: Conversation | undefined): conv is Conversation =>
    Boolean(
      conv
      && !state.pinnedTabKeys.includes(tabKeyOf(conv))
      && !manualModelViews.has(conv.viewId)
      && isBlankDefaultDraft(conv, hasDraftContent(conv.viewId)),
    );

  const cleanupViewResources = (viewId: string) => {
    sessionViews.cancelHistoryLoad(viewId);
    drafts.delete(viewId);
    imageDrafts.delete(viewId);
    fileDrafts.delete(viewId);
    clearConversationScroll(viewId);
    manualModelViews.delete(viewId);
  };

  const cleanupConversations = (members: readonly Conversation[]) => {
    for (const conv of members) {
      discardPersisted(conv);
      cleanupViewResources(conv.viewId);
    }
  };

  const insertConversation = (conv: Conversation, options?: { replaceActiveBlank?: boolean }) => {
    const tKey = tabKeyOf(conv);
    const currentState = get();
    const active = currentState.activeViewId ? currentState.conversations[currentState.activeViewId] : undefined;
    const replaced = options?.replaceActiveBlank && active?.viewId !== conv.viewId && isReplaceableBlankDraft(currentState, active)
      ? active
      : undefined;
    if (replaced) cleanupViewResources(replaced.viewId);
    set((state) => {
      const nextConversations = { ...state.conversations };
      let nextTabOrder = state.tabOrder;
      let nextHistory = state.tabHistory;
      if (replaced && nextConversations[replaced.viewId]) {
        const oldKey = tabKeyOf(replaced);
        delete nextConversations[replaced.viewId];
        const oldIndex = nextTabOrder.indexOf(oldKey);
        if (oldIndex !== -1 && !nextTabOrder.includes(tKey)) {
          nextTabOrder = nextTabOrder.map((key, idx) => (idx === oldIndex ? tKey : key));
        } else {
          nextTabOrder = nextTabOrder.filter((key) => key !== oldKey);
          if (!nextTabOrder.includes(tKey)) nextTabOrder = [...nextTabOrder, tKey];
        }
        nextHistory = nextHistory.filter((key) => key !== oldKey);
      } else if (!nextTabOrder.includes(tKey)) {
        nextTabOrder = [...nextTabOrder, tKey];
      }
      nextConversations[conv.viewId] = conv;
      return {
        conversations: nextConversations,
        tabOrder: nextTabOrder,
        tabHistory: pushTabHistory(nextHistory, tKey),
        activeViewId: conv.viewId,
      };
    });
  };

  const applyPersistedTabs = (
    snapshot: PersistedTabsState,
    options: { replaceBlankDraft: boolean },
  ) => {
    const state = get();
    let baseConversations = { ...state.conversations };
    let baseTabOrder = [...state.tabOrder];
    let basePinned = [...state.pinnedTabKeys];
    let baseHistory = [...state.tabHistory];

    if (options.replaceBlankDraft) {
      const existingList = Object.values(baseConversations);
      if (existingList.length === 1) {
        const only = existingList[0]!;
        if (isReplaceableBlankDraft(state, only)) {
          cleanupViewResources(only.viewId);
          baseConversations = {};
          baseTabOrder = [];
          basePinned = [];
          baseHistory = [];
        }
      }
    }

    const occupiedViewIds = new Set(Object.keys(baseConversations));
    const existingByPersistedKey = new Map<string, Conversation>();
    for (const conv of Object.values(baseConversations)) {
      if (conv.sessionId && !conv.compareId) {
        existingByPersistedKey.set(
          persistedTabKey({ agent: conv.agent, projectPath: conv.projectPath, sessionId: conv.sessionId }),
          conv,
        );
      }
    }

    const restoredPinned: string[] = [];
    const restoredRegular: string[] = [];
    const keyToViewId = new Map<string, string>();

    for (const item of snapshot.items) {
      const pKey = persistedTabKey(item);
      let conv = existingByPersistedKey.get(pKey);
      if (!conv) {
        conv = createDeferredConversation(item, occupiedViewIds);
        baseConversations[conv.viewId] = conv;
      }
      const tKey = tabKeyOf(conv);
      keyToViewId.set(pKey, conv.viewId);
      if (item.pinned) restoredPinned.push(tKey);
      else restoredRegular.push(tKey);
    }

    const nextPinned = [...new Set([...basePinned, ...restoredPinned])];
    const nextPinnedSet = new Set(nextPinned);
    const existingRegular = baseTabOrder.filter((key) => !nextPinnedSet.has(key));
    const nextTabOrder = [
      ...new Set([...nextPinned, ...restoredRegular, ...existingRegular]),
    ];

    const preferredViewId = (snapshot.activeKey ? keyToViewId.get(snapshot.activeKey) : undefined)
      ?? (snapshot.items[0] ? keyToViewId.get(persistedTabKey(snapshot.items[0])) : undefined)
      ?? state.activeViewId;
    const activeConv = preferredViewId ? baseConversations[preferredViewId] : undefined;
    const nextHistory = activeConv ? pushTabHistory(baseHistory, tabKeyOf(activeConv)) : baseHistory;

    set({
      conversations: baseConversations,
      tabOrder: nextTabOrder,
      pinnedTabKeys: nextPinned,
      tabHistory: nextHistory,
      activeViewId: preferredViewId ?? null,
      pendingRestoreTabs: null,
      tabsPersistPaused: false,
    });

    triggerDeferredLoadIfNeeded(preferredViewId ?? null);
  };

  const closeTabsBatch = async (
    mode: BatchCloseMode,
    targetKey?: string,
  ): Promise<{ closed: number; skippedRunning: number }> => {
    const tabs = orderedTabs();
    const { closable, skippedRunning } = computeBatchCloseTargets(tabs, mode, targetKey);
    const closedTabs: typeof closable = [];

    for (const tab of closable) {
      let failed = false;
      for (const conv of tab.conversations) {
        if (!conv.sessionKey) continue;
        try {
          await hcode.invoke("chat:close", conv.sessionKey);
          sessionViews.forget(conv.sessionKey);
        } catch (error) {
          toast(`关闭会话失败：${errorMessage(error)}`, { variant: "warning" });
          failed = true;
          break;
        }
      }
      if (!failed) {
        cleanupConversations(tab.conversations);
        closedTabs.push(tab);
      }
    }

    if (closedTabs.length > 0) {
      const closedTabKeys = new Set(closedTabs.map((tab) => tab.key));
      const closedViewIds = new Set(closedTabs.flatMap((tab) => tab.viewIds));
      let nextActiveViewId: string | null = null;

      set((state) => {
        const previousTabs = orderedTabs(state);
        const previousOrder = previousTabs.map((tab) => tab.key);
        const activeConv = state.activeViewId ? state.conversations[state.activeViewId] : undefined;
        const activeTabKey = activeConv ? tabKeyOf(activeConv) : null;

        const nextConversations: Record<string, Conversation> = {};
        for (const [id, conv] of Object.entries(state.conversations)) {
          if (!closedViewIds.has(id)) nextConversations[id] = conv;
        }

        const nextTabOrder = state.tabOrder.filter((key) => !closedTabKeys.has(key));
        const nextPinned = state.pinnedTabKeys.filter((key) => !closedTabKeys.has(key));
        const nextHistory = state.tabHistory.filter((key) => !closedTabKeys.has(key));
        const nextLastCompare = { ...state.lastCompareViewIds };
        for (const key of closedTabKeys) delete nextLastCompare[key];

        const remainingTabs = deriveOrderedTabs(nextConversations, nextTabOrder, nextPinned, nextLastCompare);
        if (state.activeViewId && !closedViewIds.has(state.activeViewId)) {
          nextActiveViewId = state.activeViewId;
        } else {
          const nextKey = activeTabKey
            ? selectNextActiveTab(remainingTabs.map((t) => t.key), activeTabKey, previousOrder, nextHistory)
            : (remainingTabs[0]?.key ?? null);
          nextActiveViewId = nextKey ? (remainingTabs.find((t) => t.key === nextKey)?.primaryViewId ?? null) : null;
        }

        return {
          conversations: nextConversations,
          tabOrder: nextTabOrder,
          pinnedTabKeys: nextPinned,
          tabHistory: nextActiveViewId && nextConversations[nextActiveViewId]
            ? pushTabHistory(nextHistory, tabKeyOf(nextConversations[nextActiveViewId]!))
            : nextHistory,
          lastCompareViewIds: nextLastCompare,
          activeViewId: nextActiveViewId,
        };
      });

      triggerDeferredLoadIfNeeded(nextActiveViewId);
    }

    if (skippedRunning > 0) {
      toast(
        closedTabs.length > 0
          ? `已关闭 ${closedTabs.length} 个标签，跳过 ${skippedRunning} 个运行中的会话`
          : `没有可关闭的标签，已跳过 ${skippedRunning} 个运行中的会话`,
        { variant: "warning" },
      );
    }

    return { closed: closedTabs.length, skippedRunning };
  };

  return {
    ready: false,
    settings: DEFAULT_SETTINGS,
    agentStatuses: null,
    models: {},
    modelsLoading: {},
    modelErrors: {},
    projects: [],
    sessions: {},
    sessionListRefreshing: false,
    sessionErrors: {},
    conversationWorkspacePending: false,
    expanded: {},
    search: "",
    conversations: {},
    activeViewId: null,
    tabOrder: [],
    pinnedTabKeys: [],
    tabHistory: [],
    lastCompareViewIds: {},
    pendingRestoreTabs: null,
    tabsPersistPaused: true,
    permissions: {},
    sidebarCollapsed: false,
    settingsOpen: false,
    remoteProjectDialogOpen: false,
    setRemoteProjectDialogOpen(open) { set({ remoteProjectDialogOpen: open }); },
    settingsTab: "general",
    fullscreen: false,
    composerPrefill: null,

    async init() {
      subscribeEvents();
      const settings = await hcode.invoke("settings:get");
      useUiStore.getState().setTheme(settings.theme);
      set({ settings });
      const savedTabs = !isRemote
        ? sanitizePersistedTabs(await hcode.invoke("tabs:get").catch(() => null))
        : null;
      await get().refreshProjects();
      // 默认展开最近活跃的项目
      const first = get().projects[0];
      if (first) get().toggleProject(first.path, true);
      const conversation = get().projects.find((project) => project.purpose === "conversation");
      if (conversation && conversation !== first) get().toggleProject(conversation.path, true);
      // 首帧前建好非项目草稿并收起窄屏侧栏，避免刷新后先闪出项目列表
      if (isNarrowRemote()) set({ sidebarCollapsed: true });
      const link = isRemote ? takeSessionLink() : null;
      if (link) await openSessionLink(get, link).catch((error) => toast(`打开通知对应的会话失败：${errorMessage(error)}`, { variant: "warning" }));

      if (!isRemote && savedTabs && settings.tabRestoreMode === "always") {
        applyPersistedTabs(savedTabs, { replaceBlankDraft: false });
      } else if (!isRemote && savedTabs && settings.tabRestoreMode === "ask") {
        set({ pendingRestoreTabs: savedTabs, tabsPersistPaused: true });
        if (!get().activeViewId) await get().workOutsideProject(true);
      } else {
        if (!get().activeViewId) await get().workOutsideProject(true);
        if (!isRemote) set({ tabsPersistPaused: false });
      }

      set({ ready: true });
      if (!isRemote) {
        await openExternalProjects();
        await openExternalSessions();
      }
      await get().refreshAgentStatuses();
    },

    async refreshAgentStatuses() {
      const paths = get().settings.agentPaths;
      const agentStatuses = await hcode.invoke("agent:status");
      const currentPaths = get().settings.agentPaths;
      if (AGENT_KINDS.some((kind) => paths[kind] !== currentPaths[kind])) return;
      set({ agentStatuses });
      for (const conv of Object.values(get().conversations)) {
        switchDraftAgent(conv.viewId, conv.agent);
      }
    },

    async refreshSessionList() { await refreshSessionList(get, set); },
    async refreshConversation(viewId) {
      await refreshConversation(viewId, get, patchHistory);
      codexHistory.flush(viewId);
    },
    async refreshProjects() {
      try {
        set({ projects: await hcode.invoke("projects:list") });
      } catch (error) {
        toast(`读取项目失败：${errorMessage(error)}`, { variant: "warning" });
      }
    },

    async loadSessions(projectPath) {
      try {
        const list = await hcode.invoke("sessions:list", projectPath);
        set((state) => ({
          sessions: { ...state.sessions, [projectPath]: withLiveSessions(list, projectPath, state.conversations) },
          sessionErrors: { ...state.sessionErrors, [projectPath]: undefined },
        }));
      } catch (error) {
        const message = errorMessage(error);
        set((state) => ({ sessionErrors: { ...state.sessionErrors, [projectPath]: message } }));
        toast(`读取会话失败：${message}`, { variant: "warning" });
      }
    },

    toggleProject(projectPath, expanded) {
      const next = expanded ?? !get().expanded[projectPath];
      set((state) => ({ expanded: { ...state.expanded, [projectPath]: next } }));
      if (next) void get().loadSessions(projectPath);
    },

    setSearch(search) {
      set({ search });
    },

    async loadEarlierHistory(viewId) { await loadRemoteHistory(viewId, get, patchHistory); },

    async openSession(summary, complete = false) {
      const existing = Object.values(get().conversations).find(
        (conv) => conv.agent === summary.agent && conv.projectPath === summary.projectPath && conv.sessionId === summary.id,
      );
      if (existing) {
        if (existing.deferredLoad) {
          patchConversation(existing.viewId, { deferredLoad: false, loading: true, loadError: undefined });
          get().activateView(existing.viewId);
          await loadConversationHistory(existing.viewId, summary, complete);
          return;
        }
        get().activateView(existing.viewId);
        const live = sessionViews.viewPatch(summary);
        if (live) patchConversation(existing.viewId, live);
        if (complete && isRemote && existing.earlierRows) await loadRemoteHistory(existing.viewId, get, patchHistory, true);
        return;
      }
      const { settings, models } = get();
      const viewId = get().conversations[summary.id] ? `${summary.agent}:${summary.id}` : summary.id;
      manualModelViews.delete(viewId);
      // 重启前排队没发出去的消息：恢复后暂停，等用户点「继续」
      const queue = loadQueue(summary.id);
      const live = sessionViews.viewPatch(summary);
      const liveModel = live?.activeModel;
      const selection = liveModel
        ? resolveModelSelection(summary.agent, models[summary.agent], liveModel, "")
        : resolveModelSelection(summary.agent, models[summary.agent], getDefaultModel(settings, summary.agent), settings.defaultEfforts[summary.agent]);
      const conv: Conversation = {
        viewId,
        agent: summary.agent,
        projectPath: summary.projectPath,
        sessionId: summary.id,
        title: summary.title,
        rows: [],
        loading: true,
        deferredLoad: false,
        runState: "idle",
        permissionMode: settings.defaultPermissionModes[summary.agent],
        model: selection.model,
        effort: selection.effort,
        codexSpeed: settings.codexSpeed,
        queue,
        ...(queue.length ? { queuePaused: "stopped" as const } : {}),
        ...live,
      };
      insertConversation(conv, { replaceActiveBlank: true });
      maybeClearPendingRestore();
      await loadConversationHistory(viewId, summary, complete);
    },

    async workOutsideProject(newDraft = false) {
      if (get().conversationWorkspacePending) return;
      set({ conversationWorkspacePending: true });
      try {
        await selectConversationWorkspace(get, newDraft);
      } catch (error) {
        toast(`打开对话工作目录失败：${errorMessage(error)}`, { variant: "warning" });
        if (!get().activeViewId) get().newChat("");
      } finally {
        set({ conversationWorkspacePending: false });
      }
    },

    newChat(projectPath, agentOverride, options) {
      const { settings, conversations, sessions } = get();
      const preferred = agentOverride ?? settings.projectDefaultAgents[projectPath] ?? lastProjectAgent(sessions[projectPath]) ?? settings.defaultAgent;
      const agent = availableDraftAgent(preferred);
      // 同一项目已有空白草稿时默认复用；forceNew 为 true 时强制新建空白标签
      if (!options?.forceNew) {
        const draft = Object.values(conversations).find(
          (conv) => conv.projectPath === projectPath && !conv.sessionKey && !conv.sessionId && !conv.compareId,
        );
        if (draft) {
          get().activateView(draft.viewId);
          if (agentOverride && draft.agent !== agentOverride) get().setDraftAgent(agentOverride);
          return;
        }
      }
      const viewId = `draft-${Date.now()}-${++draftSeq}`;
      const conv = draftConversation(viewId, projectPath, agent);
      insertConversation(conv, { replaceActiveBlank: !options?.forceNew });
      // 项目未展开时会话列表尚未加载，读取后再沿用上次的 CLI（用户已手动切换则不覆盖）。
      if (agentOverride || settings.projectDefaultAgents[projectPath] || !projectPath || sessions[projectPath]) return;
      void get().loadSessions(projectPath).then(() => {
        const last = lastProjectAgent(get().sessions[projectPath]);
        const draft = get().conversations[viewId];
        if (last && draft && !draft.sessionKey && !draft.sessionId && draft.agent === agent) switchDraftAgent(viewId, last);
      });
    },

    setDraftAgent(agent) {
      const conv = activeConversation();
      if (conv) switchDraftAgent(conv.viewId, agent);
    },

    setDraftProject(projectPath) {
      const conv = activeConversation();
      if (!conv || conv.sessionKey || conv.sessionId || conv.projectPath === projectPath) return;
      patchConversation(conv.viewId, { projectPath });
      const defaultAgent = get().settings.projectDefaultAgents[projectPath];
      if (defaultAgent) switchDraftAgent(conv.viewId, defaultAgent);
      get().toggleProject(projectPath, true);
    },

    async loadModels(agent, refresh = false) {
      if (get().modelsLoading[agent] || !refresh && get().models[agent]) return;
      const path = get().settings.agentPaths[agent];
      set((state) => ({ modelsLoading: { ...state.modelsLoading, [agent]: true }, modelErrors: { ...state.modelErrors, [agent]: undefined } }));
      try {
        const list = await hcode.invoke("agent:models", agent, refresh);
        if (get().settings.agentPaths[agent] === path) set((state) => {
          if (agent !== "agy") return { models: { ...state.models, [agent]: list } };
          let conversations = state.conversations;
          for (const [id, conv] of Object.entries(state.conversations)) {
            if (conv.agent !== "agy") continue;
            const next = normalizeAgyModelSelection(list, conv.model, conv.effort);
            if (next.model === conv.model && next.effort === conv.effort) continue;
            if (conversations === state.conversations) conversations = { ...state.conversations };
            conversations[id] = { ...conv, model: next.model, effort: next.effort };
          }
          return { models: { ...state.models, [agent]: list }, conversations };
        });
      } catch (error) {
        if (get().settings.agentPaths[agent] === path) set((state) => ({ modelErrors: { ...state.modelErrors, [agent]: error instanceof Error ? error.message : String(error) } }));
      } finally {
        set((state) => ({ modelsLoading: { ...state.modelsLoading, [agent]: false } }));
        if (get().settings.agentPaths[agent] !== path) void get().loadModels(agent, true);
      }
    },

    async send(text, images = [], files = [], signal) {
      const { activeViewId } = get();
      return activeViewId ? sendConversation(activeViewId, text, images, files, signal) : false;
    },

    async sendGroup(text, images, files, signal) {
      const active = activeConversation();
      if (!active) return false;
      const results = await Promise.all(groupOf(active).map(async (conv) => {
        if (conv.runState === "running" || conv.runState === "awaitingApproval") {
          enqueueConversation(conv.viewId, text, images, files);
          return true;
        }
        return sendConversation(conv.viewId, text, images, files, signal);
      }));
      return results.some(Boolean);
    },

    enqueue(text, images, files) {
      const conv = activeConversation();
      if (conv) enqueueConversation(conv.viewId, text, images, files);
    },

    steer(text, images, files) {
      const conv = activeConversation();
      if (!conv || (!text.trim() && images.length === 0 && files.length === 0)) return;
      if (!canSteer(conv, text)) {
        enqueueConversation(conv.viewId, text, images, files);
        return;
      }
      void steerConversation(conv.viewId, { id: crypto.randomUUID(), text, images, files }, get, patchConversation, returnToQueue);
    },

    async answerAsyncQuestion(viewId, id, answer, images = []) {
      const conv = get().conversations[viewId];
      const question = conv && pendingAsyncQuestions(conv.rows).find(item => item.id === id);
      const reply = answer.trim() || (images.length ? IMAGE_ONLY_ANSWER : "");
      if (!question || !conv || conv.agent !== "codex" || !reply) throw new Error("当前问题已不可回复");
      if (conv.asyncAnswerStates?.[id]) return;
      const mark = (status?: "sending" | "sent") => {
        const current = get().conversations[viewId];
        if (!current) return;
        const states = { ...current.asyncAnswerStates };
        if (status) states[id] = status;
        else delete states[id];
        patchConversation(viewId, { asyncAnswerStates: states });
      };
      const text = encodeAsyncReply(question, reply);
      mark("sending");
      try {
        if (conv.runState === "running" || conv.runState === "awaitingApproval") {
          if (!conv.sessionKey) throw new Error("无法连接当前回合，请刷新后重试");
          const result = await hcode.invoke("chat:steer", { sessionKey: conv.sessionKey, text, ...(images.length ? { images } : {}) });
          if (!result.delivered) throw new Error(result.reason);
        } else if (!await sendConversation(viewId, text, images, [])) {
          throw new Error(get().conversations[viewId]?.error ?? "回复未发送，请重试");
        }
        mark("sent");
      } catch (error) {
        mark();
        throw error;
      }
    },

    dismissAsyncQuestion(viewId, id) {
      const conv = get().conversations[viewId];
      if (!conv || conv.asyncAnswerStates?.[id]) return;
      patchConversation(viewId, { asyncAnswerStates: { ...conv.asyncAnswerStates, [id]: "dismissed" } });
    },

    steerQueued(id) {
      const conv = activeConversation();
      const item = conv?.queue.find((queued) => queued.id === id);
      if (!conv || !item || !canSteer(conv, item.text)) return;
      patchConversation(conv.viewId, { queue: conv.queue.filter((queued) => queued.id !== id) });
      void steerConversation(conv.viewId, item, get, patchConversation, returnToQueue);
    },

    removeQueued(id) {
      const conv = activeConversation();
      if (conv) patchConversation(conv.viewId, { queue: conv.queue.filter((item) => item.id !== id) });
    },

    resumeQueue() {
      const conv = activeConversation();
      if (!conv) return;
      patchConversation(conv.viewId, { queuePaused: undefined });
      drainQueue(conv.viewId);
    },

    async interrupt() {
      const active = activeConversation();
      if (!active) return;
      // 用户主动停止后保留队列但不自动发送；对比组里的会话一起停止
      await Promise.all(groupOf(active).map(async (conv) => {
        if (!conv.sessionKey) return;
        patchConversation(conv.viewId, { queuePaused: "stopped" });
        await hcode.invoke("chat:interrupt", conv.sessionKey);
      }));
    },

    /** 活动委派可能锁定权限，宿主确认后才能展示新模式并继续审批计划。 */
    async setPermissionMode(mode) {
      const conv = activeConversation();
      if (!conv) return false;
      if (conv.sessionKey) {
        try {
          await hcode.invoke("chat:setPermissionMode", conv.sessionKey, mode);
        } catch (error) {
          toast(`切换权限失败，${errorMessage(error)}`, { variant: "warning" });
          return false;
        }
      }
      patchConversation(conv.viewId, { permissionMode: mode });
      return true;
    },

    async setModel(model) {
      const conv = activeConversation();
      if (!conv) return;
      manualModelViews.add(conv.viewId);
      const usage = !conv.sessionKey ? withAgyModelUsage(conv.agent, conv.usage, model) : conv.usage;
      patchConversation(conv.viewId, { model, ...(usage !== conv.usage ? { usage } : {}) });
      await get().updateSettings({ lastSelectedModels: { [conv.agent]: model } });
      if (conv.sessionKey) await hcode.invoke("chat:setModel", conv.sessionKey, model).catch(() => undefined);
    },

    async setEffort(effort) {
      const conv = activeConversation();
      if (!conv) return;
      manualModelViews.add(conv.viewId);
      patchConversation(conv.viewId, { effort });
      await get().updateSettings({ defaultEfforts: { [conv.agent]: effort } });
    },

    async setCodexSpeed(codexSpeed) {
      const conv = activeConversation();
      if (!conv || conv.agent !== "codex") return;
      patchConversation(conv.viewId, { codexSpeed });
      await get().updateSettings({ codexSpeed });
    },

    async respondPermission(interactionId, decision) {
      await hcode.invoke("permission:respond", interactionId, decision);
    },

    async answerWithImages(sessionKey, answer, text, images) {
      const conv = Object.values(get().conversations).find(item => item.sessionKey === sessionKey);
      if (!conv) throw new Error("会话已关闭");
      await steerConversation(conv.viewId, { id: crypto.randomUUID(), text, images, files: [] }, get, patchConversation, returnToQueue, answer);
    },

    async addProject() {
      if (isRemote) { set({ remoteProjectDialogOpen: true }); return; }
      const project = await hcode.invoke("projects:add");
      if (!project) return;
      await get().refreshProjects();
      get().toggleProject(project.path, true);
      // 正在编辑的草稿直接挪到新项目，保留已输入的内容
      const conv = activeConversation();
      if (conv && !conv.sessionKey && !conv.sessionId) get().setDraftProject(project.path);
      else get().newChat(project.path);
    },

    async setProjectPinned(path, pinned) {
      await hcode.invoke("projects:setPinned", path, pinned);
      await get().refreshProjects();
    },

    async removeProject(path) {
      await hcode.invoke("projects:remove", path);
      await get().refreshProjects();
    },

    async reorderProjects(activePath, overPath) {
      const projects = get().projects;
      const from = projects.findIndex((project) => project.path === activePath);
      const to = projects.findIndex((project) => project.path === overPath);
      if (from === -1 || to === -1 || from === to) return;
      // 先乐观更新，避免松手后项目弹回原位再跳到新位置
      const next = arrayMove(projects, from, to);
      set({ projects: next });
      await hcode.invoke("projects:reorder", next.map((project) => project.path));
      await get().refreshProjects();
    },

    async renameSession(summary, title) {
      await hcode.invoke("sessions:rename", { agent: summary.agent, id: summary.id, projectPath: summary.projectPath }, title);
      const conv = Object.values(get().conversations).find((c) => c.agent === summary.agent && c.sessionId === summary.id);
      if (conv) patchConversation(conv.viewId, { title });
      await Promise.all([get().loadSessions(summary.projectPath), get().refreshProjects()]);
    },

    setSessionPinned(summary, pinned) {
      pinUpdate = pinUpdate.then(async () => {
        const key = sessionPinKey(summary);
        const current = get().settings.pinnedSessions;
        const next = pinned ? [...new Set([...current, key])] : current.filter((item) => item !== key);
        await get().updateSettings({ pinnedSessions: next });
      }).catch((error) => {
        toast(`置顶设置失败：${errorMessage(error)}`, { variant: "warning" });
      });
      return pinUpdate;
    },

    async deleteSession(summary) {
      const conv = Object.values(get().conversations).find((c) => c.agent === summary.agent && c.sessionId === summary.id);
      try {
        // 先关闭主进程里的活动会话，避免 CLI 进程继续写已删除的会话文件
        if (conv?.sessionKey) {
          await hcode.invoke("chat:close", conv.sessionKey);
          sessionViews.forget(conv.sessionKey);
        }
        const settings = await hcode.invoke("sessions:delete", { agent: summary.agent, id: summary.id, projectPath: summary.projectPath });
        set({ settings });
      } catch (error) {
        toast(`删除失败：${errorMessage(error)}`, { variant: "warning" });
        return;
      }
      discardPersisted(conv ?? { sessionId: summary.id, projectPath: summary.projectPath });
      if (conv) {
        cleanupConversations([conv]);
        let nextActiveViewId: string | null = null;
        set((state) => {
          const previousTabs = orderedTabs(state);
          const previousOrder = previousTabs.map((tab) => tab.key);
          const { [conv.viewId]: _removed, ...rest } = state.conversations;
          const tKey = tabKeyOf(conv);
          const stillHasGroup = Object.values(rest).some((item) => tabKeyOf(item) === tKey);
          const nextTabOrder = stillHasGroup ? state.tabOrder : state.tabOrder.filter((key) => key !== tKey);
          const nextPinned = stillHasGroup ? state.pinnedTabKeys : state.pinnedTabKeys.filter((key) => key !== tKey);
          const nextHistory = stillHasGroup ? state.tabHistory : state.tabHistory.filter((key) => key !== tKey);
          const nextLastCompare = { ...state.lastCompareViewIds };
          if (!stillHasGroup || nextLastCompare[tKey] === conv.viewId) delete nextLastCompare[tKey];

          if (state.activeViewId !== conv.viewId) {
            nextActiveViewId = state.activeViewId;
          } else {
            const remainingTabs = deriveOrderedTabs(rest, nextTabOrder, nextPinned, nextLastCompare);
            const nextKey = stillHasGroup
              ? tKey
              : selectNextActiveTab(remainingTabs.map((t) => t.key), tKey, previousOrder, nextHistory);
            nextActiveViewId = nextKey ? (remainingTabs.find((t) => t.key === nextKey)?.primaryViewId ?? null) : null;
          }

          return {
            conversations: rest,
            tabOrder: nextTabOrder,
            pinnedTabKeys: nextPinned,
            tabHistory: nextActiveViewId && rest[nextActiveViewId]
              ? pushTabHistory(nextHistory, tabKeyOf(rest[nextActiveViewId]!))
              : nextHistory,
            lastCompareViewIds: nextLastCompare,
            activeViewId: nextActiveViewId,
          };
        });
        triggerDeferredLoadIfNeeded(nextActiveViewId);
      }
      await Promise.all([get().loadSessions(summary.projectPath), get().refreshProjects()]);
    },

    async forkFromMessage(rowId, mode) {
      let conv = activeConversation();
      if (!conv?.sessionId || !AGENTS[conv.agent].fork) return;
      if (conv.earlierRows) {
        await loadRemoteHistory(conv.viewId, get, patchHistory, true);
        conv = get().conversations[conv.viewId];
        if (!conv?.sessionId || conv.earlierRows) return;
      }
      const users = conv.rows.filter(isTurnStartInput);
      const turnIndex = users.findIndex((row) => row.rowId === rowId);
      const row = users[turnIndex];
      if (!row) return;
      let summary: SessionSummary | null;
      let attachments: Awaited<ReturnType<typeof restoreMessageAttachments>> | undefined;
      try {
        if (mode === "rewind") attachments = await restoreMessageAttachments(row);
        summary = await hcode.invoke("sessions:fork", {
          ref: { agent: conv.agent, id: conv.sessionId, projectPath: conv.projectPath },
          turnIndex,
          turnCount: users.length,
          mode,
        });
      } catch (error) {
        toast(`分叉失败：${errorMessage(error)}`, { variant: "warning" });
        return;
      }
      // 回退到第一条消息之前没有可保留的内容，直接开新会话
      if (!summary) get().newChat(conv.projectPath, conv.agent);
      const viewId = summary?.id ?? get().activeViewId;
      if (mode === "rewind" && viewId) {
        // 在新视图的输入框挂载前写入草稿
        drafts.set(viewId, row.text);
        imageDrafts.set(viewId, attachments!.images);
        fileDrafts.set(viewId, attachments!.files);
      }
      if (summary) {
        await get().openSession(summary);
        void get().loadSessions(conv.projectPath);
      }
    },

    async retryMessage(rowId) {
      const conv = activeConversation();
      const row = conv?.rows.find((item) => item.rowId === rowId);
      if (!conv || row?.kind !== "userInput" || conv.runState === "running" || conv.runState === "awaitingApproval") return;
      try {
        const { images, files } = await restoreMessageAttachments(row);
        await sendConversation(conv.viewId, row.text, images, files);
      } catch (error) { toast(`重发失败：${errorMessage(error)}`, { variant: "warning" }); }
    },

    async editMessage(rowId) {
      const conv = activeConversation();
      const row = conv?.rows.find((item) => item.rowId === rowId);
      if (!conv || row?.kind !== "userInput") return;
      try {
        const { images, files } = await restoreMessageAttachments(row);
        if (get().activeViewId === conv.viewId) set({ composerPrefill: { viewId: conv.viewId, text: row.text, images, files } });
      } catch (error) { toast(`读取消息附件失败：${errorMessage(error)}`, { variant: "warning" }); }
    },

    async updateSettings(patch) {
      const settings = await hcode.invoke("settings:set", patch);
      set({ settings });
      if (patch.theme) useUiStore.getState().setTheme(patch.theme);
      if (patch.tabRestoreMode === "never" && (get().pendingRestoreTabs || get().tabsPersistPaused)) {
        get().dismissPendingRestoreTabs();
      }
      if (patch.agentPaths !== undefined) {
        set((state) => {
          const models = { ...state.models }, modelErrors = { ...state.modelErrors };
          for (const agent of Object.keys(patch.agentPaths!) as AgentKind[]) { delete models[agent]; delete modelErrors[agent]; }
          return { models, modelErrors };
        });
        await get().refreshAgentStatuses();
      }
    },

    setSidebarCollapsed(collapsed) {
      set({ sidebarCollapsed: collapsed });
    },

    setSettingsOpen(open, tab) {
      set({ settingsOpen: open, ...(tab ? { settingsTab: tab } : {}) });
    },

    async closeActiveView() {
      const { activeViewId, conversations } = get();
      if (!activeViewId) return;
      const conv = conversations[activeViewId];
      if (!conv) return;
      await get().closeTab(tabKeyOf(conv), { allowPinned: false });
    },

    async closeView(viewId) {
      const conv = get().conversations[viewId];
      if (!conv) return false;
      return get().closeTab(tabKeyOf(conv), { allowPinned: true });
    },

    async closeTab(tabKey, options) {
      const tab = orderedTabs().find((item) => item.key === tabKey);
      if (!tab) return false;
      if (tab.pinned && options?.allowPinned === false) {
        toast("该标签已固定，请先取消固定后再关闭", { variant: "warning" });
        return false;
      }
      if (isTabBusy(tab)) {
        toast("任务运行中，请先停止任务再关闭会话", { variant: "warning" });
        return false;
      }
      for (const conv of tab.conversations) {
        if (!conv.sessionKey) continue;
        try {
          await hcode.invoke("chat:close", conv.sessionKey);
          sessionViews.forget(conv.sessionKey);
        } catch (error) {
          toast(`关闭会话失败：${errorMessage(error)}`, { variant: "warning" });
          return false;
        }
      }
      cleanupConversations(tab.conversations);
      const closedViewIds = new Set(tab.viewIds);
      let nextActiveViewId: string | null = null;

      set((state) => {
        const previousTabs = orderedTabs(state);
        const previousOrder = previousTabs.map((item) => item.key);
        const nextConversations: Record<string, Conversation> = {};
        let removedAny = false;
        for (const [id, conv] of Object.entries(state.conversations)) {
          if (closedViewIds.has(id)) removedAny = true;
          else nextConversations[id] = conv;
        }
        if (!removedAny) return state;

        const nextTabOrder = state.tabOrder.filter((key) => key !== tabKey);
        const nextPinned = state.pinnedTabKeys.filter((key) => key !== tabKey);
        const nextHistory = state.tabHistory.filter((key) => key !== tabKey);
        const nextLastCompare = { ...state.lastCompareViewIds };
        delete nextLastCompare[tabKey];

        if (state.activeViewId && !closedViewIds.has(state.activeViewId)) {
          nextActiveViewId = state.activeViewId;
        } else {
          const remainingTabs = deriveOrderedTabs(nextConversations, nextTabOrder, nextPinned, nextLastCompare);
          const nextKey = selectNextActiveTab(remainingTabs.map((item) => item.key), tabKey, previousOrder, nextHistory);
          nextActiveViewId = nextKey ? (remainingTabs.find((item) => item.key === nextKey)?.primaryViewId ?? null) : null;
        }

        return {
          conversations: nextConversations,
          tabOrder: nextTabOrder,
          pinnedTabKeys: nextPinned,
          tabHistory: nextActiveViewId && nextConversations[nextActiveViewId]
            ? pushTabHistory(nextHistory, tabKeyOf(nextConversations[nextActiveViewId]!))
            : nextHistory,
          lastCompareViewIds: nextLastCompare,
          activeViewId: nextActiveViewId,
        };
      });

      triggerDeferredLoadIfNeeded(nextActiveViewId);
      return true;
    },

    closeOtherTabs(tabKey) {
      return closeTabsBatch("others", tabKey);
    },

    closeAllTabs() {
      return closeTabsBatch("all");
    },

    closeTabsToLeft(tabKey) {
      return closeTabsBatch("left", tabKey);
    },

    closeTabsToRight(tabKey) {
      return closeTabsBatch("right", tabKey);
    },

    toggleTabPinned(tabKey) {
      set((state) => {
        const orderedKeys = orderedTabs(state).map((tab) => tab.key);
        const next = togglePinnedOrder(orderedKeys, state.pinnedTabKeys, tabKey);
        return {
          tabOrder: next.tabOrder,
          pinnedTabKeys: next.pinnedTabKeys,
        };
      });
    },

    reorderTabs(activeKey, overKey) {
      set((state) => {
        const orderedKeys = orderedTabs(state).map((tab) => tab.key);
        const nextOrder = reorderTabsWithinGroup(
          orderedKeys,
          new Set(state.pinnedTabKeys),
          activeKey,
          overKey,
        );
        return { tabOrder: nextOrder };
      });
    },

    activateView(viewId) {
      const conv = get().conversations[viewId];
      if (!conv) return;
      const tKey = tabKeyOf(conv);
      set((state) => ({
        activeViewId: viewId,
        tabHistory: pushTabHistory(state.tabHistory, tKey),
        ...(conv.compareId ? { lastCompareViewIds: { ...state.lastCompareViewIds, [tKey]: viewId } } : {}),
      }));
      triggerDeferredLoadIfNeeded(viewId);
    },

    activateTab(tabKey) {
      const tab = orderedTabs().find((item) => item.key === tabKey);
      if (tab) get().activateView(tab.primaryViewId);
    },

    async restorePendingTabs() {
      const snapshot = get().pendingRestoreTabs;
      if (!snapshot) {
        set({ tabsPersistPaused: false });
        return;
      }
      applyPersistedTabs(snapshot, { replaceBlankDraft: true });
    },

    dismissPendingRestoreTabs() {
      set({ pendingRestoreTabs: null, tabsPersistPaused: false });
    },

    markViewed() {
      const { activeViewId, conversations } = get();
      const active = activeViewId ? conversations[activeViewId] : undefined;
      if (!active) return;
      const stale = Object.values(conversations).filter(
        (conv) => conv.unread && (conv.viewId === active.viewId || (!!active.compareId && conv.compareId === active.compareId)),
      );
      if (stale.length === 0) return;
      set((state) => ({
        conversations: {
          ...state.conversations,
          ...Object.fromEntries(stale.map((conv) => [conv.viewId, { ...state.conversations[conv.viewId]!, unread: undefined }])),
        },
      }));
    },
  };
});

// 排队消息变化时写入 localStorage；按数组引用判断，流式输出时几乎没有开销
const savedQueues = new Map<string, QueuedMessage[]>();
useAppStore.subscribe((state) => {
  for (const conv of Object.values(state.conversations)) {
    if (!conv.sessionId || conv.compareId || savedQueues.get(conv.viewId) === conv.queue) continue;
    savedQueues.set(conv.viewId, conv.queue);
    saveQueue(conv.sessionId, conv.queue);
  }
});

installTabPersistence(useAppStore);

export function useActiveConversation(): Conversation | undefined {
  return useAppStore((state) =>
    state.activeViewId ? state.conversations[state.activeViewId] : undefined,
  );
}
