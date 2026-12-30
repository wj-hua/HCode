import type { ShortcutOverrides } from "./shortcuts.js";
// 主进程与渲染进程共用的数据类型（只放纯类型，不放实现）。
import type { ConversationRow } from "@zcode/shared/zcode-protocol-v4";
import type { InvocationSource } from "./agentInvocation.js";
import type { BackgroundTask } from './backgroundTasks.js';

export type { ConversationRow };

/** 以后接入其他 CLI 时在这里扩展。 */
export type AgentKind = "claude" | "codex" | "agy" | "dsh" | "api";

/** 各 CLI 的权限模式取值不同，可选值见 shared/agents.ts 的 AGENTS[kind].permissionModes。 */
export type PermissionMode = string;

export interface ModelOption {
  /** 传给 CLI 的模型标识；空串 = CLI 默认模型。 */
  value: string;
  label: string;
  description?: string;
  /** 分组展示使用独立字段，避免从带分隔符的名称中反推提供商。 */
  providerName?: string;
  modelName?: string;
  /** 该模型可选的思考强度（按由低到高排列）；为空表示不支持调节。 */
  efforts?: string[];
  /** 内置别名的预设档位仅供普通交互使用，尚未由当前账号的模型目录确认。 */
  presetEfforts?: true;
}

export interface SlashCommandOption {
  /** 不含前导 / 的命令名。 */
  name: string;
  description: string;
  argumentHint?: string;
  aliases?: string[];
  /** Codex 技能在界面用 / 补全，发送时转换为 app-server 的 skill 输入项。 */
  kind?: "skill";
}

export interface SlashCommandsEvent {
  sessionKey: string;
  commands: SlashCommandOption[];
}

export interface AgentStatus {
  harnessDelegation?: boolean;
  kind: AgentKind;
  found: boolean;
  path?: string;
  version?: string;
  error?: string;
}

/** agy 会话账号：当前 CLI 登录账号与会话归属账号（只含邮箱）。 */
export interface AgyAccountInfo {
  /** 当前 agy CLI 登录的账号；读不到时省略。 */
  login?: string;
  /** 会话归属的账号（创建它的账号）；新会话或无法确定时省略。 */
  owner?: string;
}

export type ExtensionAgent = "claude" | "codex";

export interface McpEntry {
  name: string;
  scope: string;
  status: string;
  enabled: boolean;
  canToggle: boolean;
  canRemove: boolean;
  detail?: string;
}

export interface SkillEntry {
  name: string;
  description: string;
  path: string;
  scope: string;
  enabled: boolean;
  canToggle: boolean;
}

export interface ExtensionsSnapshot {
  mcp: McpEntry[];
  skills: SkillEntry[];
}

export interface McpAddParams {
  agent: ExtensionAgent;
  projectPath: string;
  name: string;
  scope: "user" | "project" | "local";
  transport: "http" | "stdio";
  url?: string;
  command?: string;
  args?: string[];
}

export interface Project {
  /** 应用管理的非项目对话目录；未标记的条目为用户项目。 */
  purpose?: "conversation";
  /** 项目绝对路径（即 CLI 的 cwd），作为唯一键。 */
  path: string;
  name: string;
  lastActiveAt: number;
  sessionCount: number;
  /** 侧栏全局最近会话中属于本工作区的摘要，随项目索引刷新。 */
  recentSessions?: SessionSummary[];
  pinned: boolean;
  exists: boolean;
}

export interface ComputerBattery {
  percentage: number;
  status: "charging" | "discharging" | "charged" | "not-charging" | "unknown";
}

export interface SessionSummary {
  id: string;
  agent: AgentKind;
  projectPath: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  gitBranch?: string;
  /** 这个会话正开在某个终端里的 claude 进程中（继续发送可能与之冲突）。 */
  activeInTerminal?: boolean;
  /** 归属在该主会话下的跨 AI 委派子会话（按最近活跃时间倒序）。 */
  childSessions?: SessionSummary[];
  /** 作为跨 AI 委派子会话时的最新调用状态。 */
  invocationStatus?: "running" | "stopping" | "succeeded" | "failed" | "cancelled" | "interrupted";
}

export interface SessionSearchResult {
  session: SessionSummary;
  /** 标题命中时为空；正文命中时指向会话时间线中的行。 */
  rowId: number | null;
  snippet: string;
  kind: "title" | "user" | "assistant" | "reasoning" | "tool";
}

export interface GitBranches {
  /** 当前分支；detached HEAD 时为 null。 */
  current: string | null;
  /** 本地分支，最近提交的在前。 */
  branches: string[];
  /** 工作区中有更改的文件数；读取失败时为 null。 */
  dirtyFileCount: number | null;
}

export interface GitWorktreeFile {
  path: string;
  status: string;
  additions: number | null;
  deletions: number | null;
  untracked: boolean;
}

export interface GitWorktree {
  root: string;
  branch: string | null;
  files: GitWorktreeFile[];
}

export type GitBranchSwitchResult = { ok: true } | { ok: false; reason: "changes-would-be-overwritten" };

export interface GitBranchSwitchPreview {
  branch: string | null;
  head: string | null;
  identityReady: boolean;
  files: GitWorktreeFile[];
}

export type GitCommitAndSwitchResult = { switched: true } | { switched: false; error: string };

export interface SessionRef {
  agent: AgentKind;
  id: string;
  projectPath: string;
}

/** fork：保留到这条消息所在轮（含回复）；rewind：只保留这条消息之前的内容，消息退回输入框。 */
export type ForkMode = "fork" | "rewind";

export interface ForkParams {
  ref: SessionRef;
  /** 第几条用户消息（从 0 开始）。 */
  turnIndex: number;
  /** 界面上的用户消息总数，用于核对会话记录没有变化。 */
  turnCount: number;
  mode: ForkMode;
}

export interface SessionLoadResult {
  usage?: ChatUsage;
  /** 仅远程历史使用；桌面继续一次读取完整历史。 */
  earlierRows?: { ref: SessionRef; beforeRowId: number };
  summary: SessionSummary | null;
  rows: ConversationRow[];
  /** 会话最近一次实际使用的模型（来自历史记录）。 */
  model?: string;
  /** 会话最近一次使用的思考强度（来自历史记录）。 */
  effort?: string;
}

export interface NativeSubagent {
  id: string;
  parentId: string;
  nickname?: string;
  role?: string;
  status?: string;
}

/**
 * 增量行操作，按 ZCode v4 的语义：结构变化整行替换（upsert），文本增长用追加（append）。
 */
export type RowOp =
  | { op: "upsert"; row: ConversationRow }
  | { op: "append"; rowId: number; field: "text" | "inputText"; text: string }
  | { op: "reset"; rows: ConversationRow[] };

export type ChatRunState = "idle" | "running" | "awaitingApproval" | "error";

export interface ChatRowsEvent {
  earlierRows?: SessionLoadResult["earlierRows"];
  sessionKey: string;
  ops: RowOp[];
}

export interface ChatStateEvent {
  sessionKey: string;
  agent: AgentKind;
  sessionId?: string;
  projectPath: string;
  state: ChatRunState;
  /** 该事件属于跨 AI 委派或协作／专家模式驱动的子会话回合；用户手动发送普通消息时不置位。 */
  subSession?: boolean;
  /** 回合外仍在运行的原生后台任务数（如后台命令、后台子代理）；没有时省略。 */
  backgroundTasks?: number;
  /** 本进程收到的后台任务详情及最近结束结果。 */
  backgroundTaskDetails?: BackgroundTask[];
  /** 连接时读取的 Harness 预设与权限，实际发送时由宿主重新校验。 */
  nativePermission?: string;
  error?: string;
  permissionMode: PermissionMode;
  model?: string;
  usage?: ChatUsage;
}

/** 原生下一步输入建议是临时 UI 数据，不属于消息正文、用户草稿或执行授权。 */
export interface ChatPromptSuggestionEvent {
  sessionKey: string;
  agent: 'claude';
  projectPath: string;
  sessionId?: string;
  turnId: string;
  revision: number;
  suggestion: string | null;
}

/** 单轮结束后的计时样本；ID 用于持久化去重，不依赖界面状态转换。 */
export interface TurnStatistics {
  id: string;
  toolCalls: number;
  toolMs: number;
  incompleteTools: number;
  responseMs?: number;
}

/** HCode 实际记录到的会话累计量，不回填缺失的历史计时。 */
export interface SessionStatistics {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  usageTurns: number;
  responseMs: number;
  responseTurns: number;
  toolCalls: number;
  toolMs: number;
  incompleteTools: number;
  ttftMs: number;
  ttftTurns: number;
  activeTurnTokens: number;
  activeTurnMs: number;
  responseTokens: number;
  responseSpeedMs: number;
}

/** 当前会话最近一轮的用量。 */
export interface ChatUsage {
  turnStatistics?: TurnStatistics;
  sessionStatistics?: SessionStatistics;
  statisticsSaveError?: string;
  /** 从本轮发送到首个非空模型流式输出的时间，包含 CLI 启动；毫秒。 */
  ttftMs?: number;
  /** 本轮完成后，按 CLI 输出 Token 和对应统计口径的耗时估算的速度。 */
  outputTokensPerSecond?: number;
  /** response：完整响应用量与对应耗时配对；activeTurn：整轮耗时扣除工具/审批；未指定为流式片段估算。 */
  outputSpeedBasis?: "response" | "activeTurn";
  /** 计算速度使用的时间区间，便于核对平均吞吐；毫秒。 */
  outputSpeedDurationMs?: number;
  contextUsedTokens?: number;
  contextWindowTokens?: number;
  contextUsedPercent?: number;
  inputTokens?: number;
  outputTokens?: number;
}

export interface PermissionRequestEvent {
  /** 仅活动委派附带源会话身份，sessionKey 和 interactionId 始终属于发起审批的子会话。 */
  delegation?: { agent: AgentKind; source: InvocationSource };
  sessionKey: string;
  interactionId: string;
  toolUseId: string;
  toolName: string;
  input: Record<string, unknown>;
  title?: string;
  description?: string;
  decisionReason?: string;
  blockedPath?: string;
  /** Claude 给出的“本会话总是允许”规则；为空时不提供该选项。 */
  canAllowForSession: boolean;
  defaultToNo?: boolean;
}

export interface PermissionResolvedEvent {
  sessionKey: string;
  interactionId: string;
}

export type PermissionDecision =
  | { decision: "allow"; updatedInput?: Record<string, unknown> }
  | { decision: "allowSession" }
  | { decision: "deny"; message?: string; interrupt?: boolean };

/** 随消息发送的图片。 */
export interface ImageInput {
  /** base64，不带 data: 前缀 */
  data: string;
  mimeType: string;
  name?: string;
}

/** 本机文件附件。CLI 通过绝对路径读取，避免把视频等大文件塞进 IPC 消息。 */
export interface FileInput {
  path: string;
  name: string;
  mimeType: string;
  size: number;
}

/** 空串沿用 CLI 配置；default 为标准速度。 */
export type CodexSpeed = "" | "fast" | "default";

export interface ChatSendParams {
  agent: AgentKind;
  /** 会话 key，由渲染进程生成；主进程找不到时用它新建会话，保证事件先于 invoke 返回也能对上。 */
  sessionKey: string;
  /** 要续聊的历史会话 id。 */
  resumeSessionId?: string;
  projectPath: string;
  text: string;
  images?: ImageInput[];
  files?: FileInput[];
  permissionMode: PermissionMode;
  model?: string;
  /** 思考强度；不传 = CLI 默认。 */
  effort?: string;
  codexSpeed?: CodexSpeed;
}

/** 回合进行中向活动会话插话（turn steer）；附件规则同 ChatSendParams。 */
export interface ChatSteerParams {
  sessionKey: string;
  text: string;
  images?: ImageInput[];
  files?: FileInput[];
  /** 插话是某个待答提问的附图时一并提交答案。原生答案只能是文字，适配层须先放入插话再作答，让两者在同一间隙到达。 */
  answer?: { interactionId: string; decision: PermissionDecision };
}

/**
 * 插话结果。delivered 表示消息已进入当前回合；未投递（没有活动回合、CLI 不支持、
 * 回合恰好结束、停止时被撤回）时内容原样退回，由渲染进程放回待发送队列。
 */
export type ChatSteerResult = { delivered: true } | { delivered: false; reason: string };

/** 额度窗口：5 小时滚动窗口、周窗口，或其他时长。 */
export type QuotaWindowKind = "5h" | "weekly" | "other";

export interface QuotaWindow {
  kind: QuotaWindowKind;
  /** 显示名，如 “5 小时”“每周”“每周 · Opus”。 */
  label: string;
  /** 已用百分比，0–100。 */
  usedPercent: number;
  /** 重置时间（毫秒时间戳）。 */
  resetsAt?: number;
}

/** 共用同一组额度的模型（如 agy 的 “Gemini Models”）；只有一组时 name 为空。 */
export interface QuotaGroup {
  name?: string;
  windows: QuotaWindow[];
}

/** 额度来源：各 CLI。 */
export type QuotaSource = AgentKind;

/** 单张重置卡状态（对齐 Codex RateLimitResetCreditStatus）。 */
export type QuotaResetCreditStatus = "available" | "redeeming" | "redeemed" | "unknown";

/** 单张额度重置卡详情。 */
export interface QuotaResetCredit {
  id: string;
  status: QuotaResetCreditStatus;
  /** 发放时间（毫秒时间戳）。 */
  grantedAt?: number;
  /** 过期时间（毫秒时间戳）；缺失表示不过期。 */
  expiresAt?: number;
  title?: string;
  description?: string;
}

/** 订阅账号下的重置卡汇总。 */
export interface QuotaResetCredits {
  /** 当前可用重置卡张数。 */
  availableCount: number;
  /** 可用重置卡详情（按最早过期优先排序；后端可能截断或只给数量）。 */
  credits: QuotaResetCredit[];
  /** 是否支持通过 HCode 协议直接兑换重置卡。 */
  canRedeem: boolean;
}

/** 兑换重置卡的协议结果。 */
export type QuotaResetCreditOutcome = "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed";

export interface QuotaResetCreditRedeemResult {
  agent: QuotaSource;
  outcome: QuotaResetCreditOutcome;
  message: string;
  /** 兑换后强制刷新的最新额度快照（刷新失败时可能为空）。 */
  quota?: AgentQuota;
}

export interface AgentQuota {
  /** 本次自动查询跳过的原因，已有额度仍保留原时间。 */
  autoRefreshPaused?: string;
  agent: QuotaSource;
  /** unavailable：该登录方式没有订阅额度（API key 等）；error：读取失败。 */
  status: "ok" | "unavailable" | "error";
  message?: string;
  /** 订阅档位，如 max、plus。 */
  plan?: string;
  groups: QuotaGroup[];
  resetCredits?: QuotaResetCredits;
  updatedAt: number;
}

/** 触发通知的事件，每种事件各有一条提示音。 */
export type NotificationEvent = "start" | "done" | "error" | "approval";

/** system：系统默认提示音；xiao：内置语音；custom：用户选的音频文件；none：静音。 */
export type NotificationSound = "system" | "xiao" | "custom" | "none";

export type InterfaceMode = "coding" | "office";

export function normalizeInterfaceMode(value: unknown): InterfaceMode {
  return value === "office" ? "office" : "coding";
}

export type TabRestoreMode = "ask" | "never" | "always";

export function normalizeTabRestoreMode(value: unknown): TabRestoreMode {
  return value === "never" || value === "always" ? value : "ask";
}

export interface PersistedTabItem {
  agent: AgentKind;
  sessionId: string;
  projectPath: string;
  /** 仅用于恢复时的首帧标题占位，真正加载历史或刷新列表后会更新 */
  title: string;
  pinned?: boolean;
}

export interface PersistedTabsState {
  version: 1;
  items: PersistedTabItem[];
  /** 指向 PersistedTabItem 的复合键 `${agent}:${projectPath}:${sessionId}` */
  activeKey: string | null;
  updatedAt: number;
}

/** 应用背景：path 为本地图片/视频文件（空串 = 不启用）；blur 为模糊半径（px），mask 为蒙层不透明度（0-100）。 */
export interface BackgroundSettings {
  path: string;
  blur: number;
  mask: number;
}

export const BACKGROUND_VIDEO_EXTENSIONS = ["mp4", "webm", "mov", "m4v"];
export const BACKGROUND_IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp"];

export const isBackgroundVideo = (path: string) =>
  BACKGROUND_VIDEO_EXTENSIONS.includes(path.split(".").at(-1)?.toLowerCase() ?? "");

export interface Settings {
  theme: "system" | "light" | "dark";
  locale: "zh-CN" | "en-US";
  /** 编程模式展示命令和改动细节；办公模式侧重摘要与结果。 */
  interfaceMode: InterfaceMode;
  /** 重新打开 HCode 时是否恢复上次关闭前打开的会话标签。 */
  tabRestoreMode: TabRestoreMode;
  /** 新建会话默认使用的 CLI。 */
  defaultAgent: AgentKind;
  /** 各项目新会话优先使用的 CLI。 */
  projectDefaultAgents: Record<string, AgentKind>;
  /** 各 CLI 可执行文件路径；空串 = 自动查找。 */
  agentPaths: Record<AgentKind, string>;
  defaultPermissionModes: Record<AgentKind, PermissionMode>;
  defaultModels: Record<AgentKind, string>;
  /** 新会话使用固定模型，或沿用输入框中上次手动选择的模型。 */
  defaultModelModes: Record<AgentKind, "fixed" | "lastSelected">;
  /** 未选择过时缺省；空串表示用户手动选择了 CLI 默认模型。 */
  lastSelectedModels: Partial<Record<AgentKind, string>>;
  /** 从手动选模记录派生，只保存完整的渠道/模型 ID。 */
  recentApiModels: string[];
  /** 输入框里最近选择的思考强度（空串 = CLI 默认），新建会话沿用。 */
  defaultEfforts: Record<AgentKind, string>;
  /** Codex 输入框最近选择的速度，新会话沿用。 */
  codexSpeed: CodexSpeed;
  /** 置顶会话的 agent:sessionId 键；仅影响所属项目内的会话排序。 */
  pinnedSessions: string[];
  /** 有会话正在运行时阻止电脑休眠（显示器仍可关闭）。 */
  preventSleepWhileRunning: boolean;
  /** 开启后普通对话可通过 call_agent 系列工具委派其他 AI；关闭时普通对话保持纯聊天，已在运行的调用不受影响。 */
  agentDelegation: boolean;
  /** 仅限制 Claude 额度自动刷新，留空时不检查出口。 */
  claudeQuotaIp: string;
  memoryEnabled: boolean;
  /** 任务开始、完成、出错或等待审批时通知；后台发送系统通知。 */
  notifyOnFinish: boolean;
  /** 是否为跨 AI 委派与协作子会话发送完成和出错通知；默认关闭，等待审批仍会通知。 */
  notifySubSessions: boolean;
  /** HCode 处于后台且有任务运行或等待审批时，在屏幕上显示悬浮窗。 */
  floatingIndicator: boolean;
  notificationSound: NotificationSound;
  /** notificationSound 为 custom 时各事件的音频文件路径；空串 = 用系统提示音。 */
  customSounds: Record<NotificationEvent, string>;
  /** 任务完成、出错或等待审批时推送到微信（需扫码登录）。默认关闭。 */
  weixinNotify: boolean;
  background: BackgroundSettings;
  shortcuts: ShortcutOverrides;
  remoteControl: RemoteControlSettings;
}

/** 远程操控连接方式：ssh 为自建服务器反向隧道（默认保留兼容）；cloud 为 GTools 云中继。 */
export type RemoteControlMode = "ssh" | "cloud";

/** 远程操控：SSH 模式只记 ~/.ssh/config 别名；云中继模式只保存非敏感节点元数据，隧道凭据另存于钥匙串。 */
export interface RemoteControlSettings {
  enabled: boolean;
  /** 连接方式，缺省时兼容为 ssh。 */
  mode?: RemoteControlMode;
  /** ~/.ssh/config 中的 Host 别名（仅 ssh 模式）。 */
  sshHost: string;
  /** 服务器侧反向转发的监听地址，形如 host:port（仅 ssh 模式）。 */
  remoteBind: string;
  /** 本地服务端口；0 = 启动时随机分配。 */
  localPort: number;
  /** 通知事件流：对接方服务器用独立订阅令牌读取任务完成、出错、等待审批的摘要。默认关闭。 */
  notificationFeed: boolean;
  /** GTools 云中继网关地址（仅 cloud 模式）。 */
  cloudGatewayUrl?: string;
  /** 直连查询公网地址用的 STUN 服务，空串为默认服务（仅 cloud 模式）。 */
  directStun?: string;
  /** 已绑定的云中继节点 ID（仅 cloud 模式）。 */
  cloudNodeId?: string;
  /** 已绑定的云中继节点名称（仅 cloud 模式）。 */
  cloudNodeName?: string;
  /** 云中继模式下是否把任务通知摘要推给 GTools 推送服务。 */
  cloudNotifications?: boolean;
}

/** 按 CLI 分组的设置项。 */
type PerAgentSettingKey = "agentPaths" | "defaultPermissionModes" | "defaultModels" | "defaultModelModes" | "lastSelectedModels" | "defaultEfforts";

/** settings:set 的补丁：按 CLI 分组的字段只需传要改的 CLI，主进程逐项合并。 */
export type SettingsPatch = Partial<Omit<Settings, PerAgentSettingKey | "remoteControl" | "recentApiModels">> & {
  [K in PerAgentSettingKey]?: Partial<Settings[K]>;
} & { remoteControl?: Partial<RemoteControlSettings> };

export const DEFAULT_SETTINGS: Settings = {
  shortcuts: {},
  theme: "system",
  locale: "zh-CN",
  interfaceMode: "coding",
  tabRestoreMode: "ask",
  defaultAgent: "claude",
  projectDefaultAgents: {},
  agentPaths: { dsh: "", api: "", claude: "", codex: "", agy: "" },
  defaultPermissionModes: { dsh: "harness", api: "chat", claude: "default", codex: "on-request", agy: "default" },
  defaultModels: { dsh: "", api: "", claude: "", codex: "", agy: "" },
  defaultModelModes: { dsh: "fixed", api: "fixed", claude: "fixed", codex: "fixed", agy: "fixed" },
  lastSelectedModels: {},
  recentApiModels: [],
  defaultEfforts: { dsh: "", api: "", claude: "", codex: "", agy: "" },
  codexSpeed: "",
  pinnedSessions: [],
  preventSleepWhileRunning: true,
  agentDelegation: false,
  claudeQuotaIp: "",
  memoryEnabled: false,
  notifyOnFinish: true,
  notifySubSessions: false,
  floatingIndicator: true,
  notificationSound: "system",
  customSounds: { start: "", done: "", error: "", approval: "" },
  weixinNotify: false,
  background: { path: "", blur: 20, mask: 60 },
  remoteControl: {
    enabled: false,
    mode: "ssh",
    sshHost: "",
    remoteBind: "",
    localPort: 0,
    notificationFeed: false,
    cloudGatewayUrl: "https://hcode.codelink.ltd",
    directStun: "",
    cloudNodeId: "",
    cloudNodeName: "",
    cloudNotifications: true,
  },
};

/** 悬浮窗中的一行：一个运行中的会话（对比组合并为一行）。 */
export interface FloatingTask {
  key: string;
  viewId: string;
  agents: AgentKind[];
  title: string;
  projectName: string;
  awaiting: boolean;
  startedAt: number;
}

/** 主进程推给悬浮窗的完整状态。 */
export interface FloatingState {
  tasks: FloatingTask[];
  theme: Settings["theme"];
}

/** 尚无手动选择记录时沿用原来的固定模型。 */
export function getDefaultModel(settings: Settings, agent: AgentKind): string {
  return settings.defaultModelModes[agent] === "lastSelected"
    ? settings.lastSelectedModels[agent] ?? settings.defaultModels[agent]
    : settings.defaultModels[agent];
}
