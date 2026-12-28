// HCode 自己的少量持久化数据：设置、用户手动添加/置顶的项目。对话内容不在这里。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_SETTINGS,
  normalizeInterfaceMode,
  normalizeTabRestoreMode,
  type AgentKind,
  type PersistedTabItem,
  type PersistedTabsState,
  type SessionSummary,
  type Settings,
  type SettingsPatch,
} from "../shared/types.js";
import { recentApiSelections } from "../shared/apiChannels.js";
import { AGENT_KINDS } from "../shared/agents.js";
import { validateAllowedIp } from "./claudeQuotaIp.js";
import { sessionPinKey } from "../shared/sessionPins.js";

interface ProjectPrefs {
  pinned: string[];
  /** 项目列表的顺序即此数组顺序（侧边栏可拖动调整）。 */
  manual: string[];
  /** 旧版本按活动时间自动排序；为 false/缺省时首次加载会按活动时间初始化一次手动顺序。 */
  ordered?: boolean;
}

interface WindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  maximized?: boolean;
}

function readJson<T>(path: string, fallback: T): T {
  try {
    return { ...fallback, ...(JSON.parse(readFileSync(path, "utf8")) as T) };
  } catch {
    return fallback;
  }
}

function writeJson(path: string, value: unknown) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2));
  renameSync(tmp, path);
}

/** 合并默认值，并把 v1（只有 claude）的扁平设置迁移到按 CLI 分组的新结构。 */
function migrateSettings(raw: Record<string, unknown>): Settings {
  const { claudeQuotaIp = "" } = raw;
  const pick = <T extends object>(value: unknown, fallback: T): T =>
    value && typeof value === "object" ? { ...fallback, ...(value as Partial<T>) } : { ...fallback };
  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    ...(raw as Partial<Settings>),
    // 旧设置没有此字段时保持关闭。损坏的值不能误当成用户主动解除限制。
    claudeQuotaIp: typeof claudeQuotaIp === "string" ? claudeQuotaIp : "无效地址",
    interfaceMode: normalizeInterfaceMode(raw.interfaceMode),
    tabRestoreMode: normalizeTabRestoreMode(raw.tabRestoreMode),
    memoryEnabled: raw.memoryEnabled === true,
    notifySubSessions: raw.notifySubSessions === true,
    codexSpeed: raw.codexSpeed === "fast" || raw.codexSpeed === "default" ? raw.codexSpeed : "",
    agentPaths: pick(raw.agentPaths, DEFAULT_SETTINGS.agentPaths),
    defaultPermissionModes: pick(raw.defaultPermissionModes, DEFAULT_SETTINGS.defaultPermissionModes),
    defaultModels: pick(raw.defaultModels, DEFAULT_SETTINGS.defaultModels),
    defaultModelModes: pick(raw.defaultModelModes, DEFAULT_SETTINGS.defaultModelModes),
    lastSelectedModels: pick(raw.lastSelectedModels, DEFAULT_SETTINGS.lastSelectedModels),
    defaultEfforts: pick(raw.defaultEfforts, DEFAULT_SETTINGS.defaultEfforts),
    customSounds: pick(raw.customSounds, DEFAULT_SETTINGS.customSounds),
    background: pick(raw.background, DEFAULT_SETTINGS.background),
    shortcuts: pick(raw.shortcuts, DEFAULT_SETTINGS.shortcuts),
    remoteControl: pick(raw.remoteControl, DEFAULT_SETTINGS.remoteControl),
  };
  settings.recentApiModels = recentApiSelections(raw.recentApiModels, settings.lastSelectedModels.api);
  // 旧版内置语音已移除，沿用用户选择内置语音的意图。
  if (raw.notificationSound === "xiaoyi" || raw.notificationSound === "xiaoxiao") {
    settings.notificationSound = "xiao";
  }
  if (typeof raw.claudePath === "string" && raw.claudePath) settings.agentPaths.claude = raw.claudePath;
  if (typeof raw.defaultPermissionMode === "string") {
    settings.defaultPermissionModes.claude = raw.defaultPermissionMode;
  }
  if (typeof raw.defaultModel === "string") settings.defaultModels.claude = raw.defaultModel;
  for (const key of ["claudePath", "defaultPermissionMode", "defaultModel"]) {
    delete (settings as unknown as Record<string, unknown>)[key];
  }
  // 已移除的 CLI（step / pi）不能作为新建项目默认 CLI，回退到 claude。
  if (!AGENT_KINDS.includes(settings.defaultAgent)) settings.defaultAgent = DEFAULT_SETTINGS.defaultAgent;
  return settings;
}

/** 用补丁中有值的字段覆盖 base（undefined 视为未提供）。 */
function mergeDefined<T extends object>(base: T, patch: Partial<T> | undefined): T {
  const next = { ...base };
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value !== undefined) (next as Record<string, unknown>)[key] = value;
  }
  return next;
}

/** 按 CLI 分组的字段逐项合并，只改补丁里给出的 CLI。 */
export function mergeSettings(current: Settings, patch: SettingsPatch): Settings {
  const { agentPaths, defaultPermissionModes, defaultModels, defaultModelModes, lastSelectedModels, defaultEfforts, remoteControl, ...rest } = patch;
  return {
    ...mergeDefined(current, rest),
    claudeQuotaIp: patch.claudeQuotaIp === undefined ? current.claudeQuotaIp : validateAllowedIp(patch.claudeQuotaIp),
    interfaceMode: patch.interfaceMode === undefined ? current.interfaceMode : normalizeInterfaceMode(patch.interfaceMode),
    tabRestoreMode: patch.tabRestoreMode === undefined ? current.tabRestoreMode : normalizeTabRestoreMode(patch.tabRestoreMode),
    agentPaths: mergeDefined(current.agentPaths, agentPaths),
    defaultPermissionModes: mergeDefined(current.defaultPermissionModes, defaultPermissionModes),
    defaultModels: mergeDefined(current.defaultModels, defaultModels),
    defaultModelModes: mergeDefined(current.defaultModelModes, defaultModelModes),
    lastSelectedModels: mergeDefined(current.lastSelectedModels, lastSelectedModels),
    recentApiModels: lastSelectedModels?.api
      ? recentApiSelections(current.recentApiModels, lastSelectedModels.api)
      : current.recentApiModels,
    defaultEfforts: mergeDefined(current.defaultEfforts, defaultEfforts),
    remoteControl: mergeDefined(current.remoteControl, remoteControl),
  };
}

function parsePersistedTabsState(raw: unknown): PersistedTabsState | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  if (candidate.version !== 1 || !Array.isArray(candidate.items)) return null;
  const seen = new Set<string>();
  const items: PersistedTabItem[] = [];
  for (const entry of candidate.items) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    if (
      typeof item.agent !== "string" || !AGENT_KINDS.includes(item.agent as AgentKind)
      || typeof item.sessionId !== "string" || !item.sessionId
      || typeof item.projectPath !== "string" || !item.projectPath
      || typeof item.title !== "string"
    ) {
      continue;
    }
    const key = `${item.agent}:${item.projectPath}:${item.sessionId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({
      agent: item.agent as AgentKind,
      sessionId: item.sessionId,
      projectPath: item.projectPath,
      title: item.title,
      ...(item.pinned === true ? { pinned: true } : {}),
    });
  }
  const activeKey = typeof candidate.activeKey === "string" && seen.has(candidate.activeKey)
    ? candidate.activeKey
    : null;
  const updatedAt = typeof candidate.updatedAt === "number" && Number.isFinite(candidate.updatedAt)
    ? candidate.updatedAt
    : 0;
  return { version: 1, items, activeKey, updatedAt };
}

export class AppStore {
  private readonly settingsPath: string;
  private readonly projectsPath: string;
  private readonly windowPath: string;
  private readonly floatingPath: string;
  private readonly tabsPath: string;
  settings: Settings;
  projects: ProjectPrefs;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.settingsPath = join(dataDir, "settings.json");
    this.projectsPath = join(dataDir, "projects.json");
    this.windowPath = join(dataDir, "window.json");
    this.floatingPath = join(dataDir, "floating-window.json");
    this.tabsPath = join(dataDir, "tabs.json");
    this.settings = migrateSettings(readJson<Record<string, unknown>>(this.settingsPath, {}));
    this.projects = readJson<ProjectPrefs>(this.projectsPath, { pinned: [], manual: [] });
  }

  updateSettings(patch: SettingsPatch): Settings {
    const next = mergeSettings(this.settings, patch);
    writeJson(this.settingsPath, next);
    this.settings = next;
    return this.settings;
  }

  updateProjects(update: (prefs: ProjectPrefs) => ProjectPrefs) {
    this.projects = update(this.projects);
    writeJson(this.projectsPath, this.projects);
  }

  removeSessionPin(session: Pick<SessionSummary, "agent" | "id">): Settings {
    const key = sessionPinKey(session);
    if (!this.settings.pinnedSessions.includes(key)) return this.settings;
    return this.updateSettings({ pinnedSessions: this.settings.pinnedSessions.filter((item) => item !== key) });
  }

  readWindowState(): WindowState {
    return readJson<WindowState>(this.windowPath, { width: 1280, height: 820 });
  }

  writeWindowState(state: WindowState) {
    writeJson(this.windowPath, state);
  }

  /** 悬浮窗被拖动后的右上角位置；没拖动过时返回 undefined。 */
  readFloatingAnchor(): { right: number; top: number } | undefined {
    const anchor = readJson<{ right?: unknown; top?: unknown }>(this.floatingPath, {});
    return typeof anchor.right === "number" && typeof anchor.top === "number"
      ? { right: anchor.right, top: anchor.top }
      : undefined;
  }

  writeFloatingAnchor(anchor: { right: number; top: number }) {
    writeJson(this.floatingPath, anchor);
  }

  readTabsState(): PersistedTabsState | null {
    try {
      return parsePersistedTabsState(JSON.parse(readFileSync(this.tabsPath, "utf8")));
    } catch {
      return null;
    }
  }

  writeTabsState(state: PersistedTabsState) {
    const normalized = parsePersistedTabsState(state) ?? {
      version: 1 as const,
      items: [],
      activeKey: null,
      updatedAt: Date.now(),
    };
    writeJson(this.tabsPath, normalized);
  }
}
