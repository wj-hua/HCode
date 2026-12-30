import { useEffect, useState } from "react";
import { version as APP_VERSION } from "../../../../package.json";
import type { AgentKind, NotificationEvent, SettingsPatch } from "@hcode/shared/types";
import { getDefaultModel, isBackgroundVideo } from "@hcode/shared/types";
import { agyModelDisplayLabel, normalizeAgyModelSelection } from "@hcode/shared/agyModels";
import { APP_SHORTCUTS, formatShortcut, shortcutFromEvent, shortcutId, type ShortcutDefinition } from "@hcode/shared/shortcuts";
import { AGENT_KINDS, AGENTS } from "@hcode/shared/agents";
import { AgentBadge } from "../AgentBadge";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Switch } from "@/components/ui/switch.js";
import { cn } from "@/components/lib/utils.js";
import QRCode from "qrcode";
import type { WeixinNotifyStatus } from "@hcode/shared/remoteControl";
import { errorMessage, useAppStore, type SettingsTab } from "../store/appStore";
import { toast } from "@/components/ui/toast.js";
import { hcode, isRemote } from "../bridge";
import { GWorkLoopSettings, HCODE_CLI_TITLE } from "./GWorkLoopSettings";
import {
  isBuiltinSound,
  NOTIFICATION_EVENTS,
  NOTIFICATION_SOUND_OPTIONS,
  playNotificationSound,
} from "../notificationSound";
import { HarnessBridgeSetting } from "./HarnessBridgeSetting";
import { ApiChannels } from "./ApiChannels";
import { ClaudeQuotaIpSetting } from "./ClaudeQuotaIpSetting";
import { ExtensionsSection } from "./ExtensionsSection";
import { MemorySection } from './MemorySection';
import { useZCodeIntl } from '@/i18n/IntlProvider.js';
import { useRemoteStatus } from "../remote/useRemoteStatus";
import { DIRECT_STUN, parseStun } from "@hcode/shared/directTransfer";
import {
  Palette,
  Bot,
  Brain,
  Bell,
  Boxes,
  Monitor,
  Sun,
  Moon,
  Code2,
  SquareTerminal,
  Briefcase,
  Globe,
  Sliders,
  Volume2,
  Play,
  FolderOpen,
  Trash2,
  Check,
  CheckCircle2,
  AlertCircle,
  Loader2,
  ChevronDown,
  Sparkles,
  Search,
  X,
  RotateCcw,
  Zap,
  RefreshCw,
  Keyboard,
  Smartphone,
  Copy,
  Eye,
  EyeOff,
} from "lucide-react";


const LAST_SELECTED_MODEL_VALUE = "__hcode_last_selected_model__";

interface NavItem {
  id: SettingsTab;
  label: string;
  desc: string;
  icon: React.ComponentType<{ className?: string }>;
}

const NAV_ITEMS: NavItem[] = [
  { id: "general", label: "通用与外观", desc: "主题、语言、背景与休眠策略", icon: Palette },
  { id: "agents", label: "模型与 CLI", desc: "默认 CLI、模型、权限与 AI 委派", icon: Bot },
  { id: "api", label: "模型提供商", desc: "管理第三方 API 和模型", icon: Code2 },
  { id: "hcodeCli", label: HCODE_CLI_TITLE, desc: "配置本机程序可调用的分析和编码能力", icon: SquareTerminal },
  { id: "memory", label: "记忆", desc: "管理全局和项目记忆", icon: Brain },
  { id: "notifications", label: "通知", desc: "桌面通知、提示音与微信通知", icon: Bell },
  { id: "extensions", label: "MCP 与技能", desc: "上下文扩展与技能工具", icon: Boxes },
  { id: "shortcuts", label: "快捷键", desc: "查看与修改键盘快捷键", icon: Keyboard },
  { id: "remote", label: "远程操控", desc: "用手机浏览器访问这台电脑", icon: Smartphone },
];

const TAB_KEYWORDS: Record<SettingsTab, string[]> = {
  general: ["通用", "常规", "外观", "主题", "浅色", "深色", "暗色", "模式", "编程", "办公", "语言", "中文", "英文", "壁纸", "背景", "模糊", "蒙层", "系统", "休眠", "睡眠", "标签", "标签页", "恢复", "启动", "theme", "wallpaper", "blur", "sleep", "tab", "restore"],
  agents: ["插件", "桥接", "插件地址", "dsh", "api", "渠道", "deepseek", "harness", "模型", "额度", "出口", "ip", "自动刷新", "轮询", "cli", "agent", "claude", "codex", "antigravity", "gemini", "权限", "路径", "版本", "思考", "委派", "effort", "model", "path", "delegation"],
  hcodeCli: ["hcode cli", "hcodecli", "命令行", "本机调用", "调用指南", "调用示例", "能力配置", "gworkloop", "轻量分析", "轻逻辑", "编码重任务", "模型", "推理强度", "思考强度", "effort", "分类", "排查", "授权", "修复", "编码来源", "分析来源", "codex", "claude", "agy", "gemini", "antigravity", "cli", "api"],
  api: ["api", "模型", "提供商", "渠道", "密钥", "第三方", "自定义", "openai", "gemini", "anthropic", "deepseek"],
  memory: ["记忆", "全局", "项目", "memory"],
  notifications: ["通知", "桌面", "微信", "weixin", "wechat", "声音", "提示音", "潇", "试听", "音频", "静音", "sound", "notify", "子会话", "委派", "协作", "subsession"],
  shortcuts: ["快捷键", "键盘", "按键", "shortcut", "keyboard", ...APP_SHORTCUTS.map((entry) => entry.label.toLowerCase())],
  extensions: ["mcp", "技能", "skill", "扩展", "服务器", "stdio", "http", "tool", "插件"],
  remote: ["远程", "手机", "操控", "口令", "隧道", "remote", "ssh", "mobile"],
};

function CardGroup({
  title,
  subtitle,
  extra,
  children,
  className,
}: {
  title?: string;
  subtitle?: string;
  extra?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col gap-2", className)}>
      {(title || subtitle || extra) && (
        <div className="flex items-end justify-between px-1">
          <div className="flex flex-col gap-0.5">
            {title && <h3 className="text-ui-base font-semibold text-foreground">{title}</h3>}
            {subtitle && <p className="text-ui-xs text-foreground-subtle">{subtitle}</p>}
          </div>
          {extra}
        </div>
      )}
      <div className="overflow-hidden rounded-xl border border-border/70 bg-card/40 shadow-2xs divide-y divide-border/50">
        {children}
      </div>
    </div>
  );
}

function SettingRow({
  label,
  hint,
  badge,
  children,
  className,
}: {
  label: string;
  hint?: string;
  badge?: React.ReactNode;
  children?: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex items-center justify-between gap-6 px-4 py-3.5", className)}>
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex items-center gap-2">
          <span className="text-ui-base font-medium text-foreground">{label}</span>
          {badge}
        </div>
        {hint && <span className="text-ui-sm text-foreground-subtle leading-relaxed">{hint}</span>}
      </div>
      {children && <div className="shrink-0 flex items-center gap-2">{children}</div>}
    </div>
  );
}

function ToggleRow({
  label,
  hint,
  checked,
  onChange,
  className,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  className?: string;
}) {
  return (
    <div className={cn("flex items-center justify-between gap-6 px-4 py-3.5", className)}>
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-ui-base font-medium text-foreground">{label}</span>
        {hint && <span className="text-ui-sm text-foreground-subtle leading-relaxed">{hint}</span>}
      </div>
      <Switch checked={checked} onCheckedChange={onChange} />
    </div>
  );
}

function Segmented<T extends string>({
  value,
  options,
  onChange,
  className,
}: {
  value: T;
  options: { value: T; label: string; icon?: React.ComponentType<{ className?: string }> }[];
  onChange: (value: T) => void;
  className?: string;
}) {
  return (
    <div className={cn("inline-flex rounded-lg border border-border/80 bg-surface/60 p-0.5 shadow-2xs", className)}>
      {options.map((option) => {
        const Icon = option.icon;
        const isSelected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            onClick={() => onChange(option.value)}
            className={cn(
              "flex items-center gap-1.5 rounded-md px-2.5 py-1 text-ui-base transition-all cursor-pointer",
              isSelected
                ? "bg-background text-foreground shadow-xs font-medium"
                : "text-foreground-subtle hover:text-foreground hover:bg-surface-hover/50",
            )}
          >
            {Icon && <Icon className="size-3.5 shrink-0" />}
            <span>{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}

function StyledSelect({
  id,
  value,
  onChange,
  children,
  className,
  disabled,
}: {
  id?: string;
  value: string;
  onChange: (val: string) => void;
  children: React.ReactNode;
  className?: string;
  disabled?: boolean;
}) {
  return (
    <div className={cn("relative inline-block", className)}>
      <select
        id={id}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className="h-8 w-full appearance-none rounded-lg border border-input-border bg-input pl-3 pr-8 text-ui-base text-foreground transition-colors hover:border-input-border-hover focus:border-input-border-focused focus:bg-input-focused outline-none disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
      >
        {children}
      </select>
      <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 size-3.5 text-foreground-subtle" />
    </div>
  );
}

function GeneralTab() {
  const settings = useAppStore((state) => state.settings);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const background = settings.background;

  const update = (patch: SettingsPatch) => void updateSettings(patch);
  const updateBackground = (patch: Partial<typeof background>) =>
    void updateSettings({ background: { ...background, ...patch } });

  const pickBackground = async () => {
    const path = await hcode.invoke("app:pickBackground");
    if (path) updateBackground({ path });
  };

  const sliders = [
    { key: "blur" as const, label: "背景模糊", max: 60, unit: "px" },
    { key: "mask" as const, label: "蒙层浓度", max: 100, unit: "%" },
  ];

  return (
    <div className="flex flex-col gap-6">
      {/* 主题选择卡片 */}
      <CardGroup title="界面主题" subtitle="选择应用程序的色彩与明暗风格">
        <div className="grid grid-cols-3 gap-3 p-4">
          {[
            { value: "system" as const, label: "跟随系统", desc: "自动匹配操作系统外观", icon: Monitor },
            { value: "light" as const, label: "浅色模式", desc: "明亮清晰的标准视觉", icon: Sun },
            { value: "dark" as const, label: "深色模式", desc: "沉浸专注的暗色视觉", icon: Moon },
          ].map((item) => {
            const Icon = item.icon;
            const isSelected = settings.theme === item.value;
            return (
              <button
                key={item.value}
                type="button"
                onClick={() => update({ theme: item.value })}
                className={cn(
                  "group relative flex flex-col items-center gap-2 rounded-xl border p-3.5 text-center transition-all cursor-pointer",
                  isSelected
                    ? "border-primary bg-primary/5 shadow-xs ring-1 ring-primary/30 text-foreground"
                    : "border-border/70 bg-surface/20 text-foreground-subtle hover:border-border hover:bg-surface-hover/50 hover:text-foreground",
                )}
              >
                <div
                  className={cn(
                    "flex size-9 items-center justify-center rounded-lg border transition-colors",
                    isSelected
                      ? "border-primary/30 bg-primary/10 text-primary"
                      : "border-border/60 bg-surface text-foreground-subtle group-hover:text-foreground",
                  )}
                >
                  <Icon className="size-4.5" />
                </div>
                <div className="flex flex-col gap-0.5">
                  <span className="text-ui-base font-medium">{item.label}</span>
                  <span className="text-ui-xs text-foreground-subtle leading-tight">{item.desc}</span>
                </div>
                {isSelected && (
                  <div className="absolute top-2 right-2 flex size-4 items-center justify-center rounded-full bg-primary text-primary-foreground">
                    <Check className="size-2.5 stroke-[3]" />
                  </div>
                )}
              </button>
            );
          })}
        </div>
      </CardGroup>

      {/* 界面模式选择卡片 */}
      <CardGroup title="界面工作模式" subtitle="针对不同工作流切换界面信息密度与终端输出侧重点">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-4">
          {[
            {
              value: "coding" as const,
              label: "编程模式",
              badge: "推荐开发使用",
              desc: "显示完整的终端命令、工具调用细节与代码 Diff 变动详情，适合工程开发与代码构建",
              icon: Code2,
            },
            {
              value: "office" as const,
              label: "办公模式",
              badge: "聚焦任务交付",
              desc: "以高层级任务摘要与交付成果为主，折叠繁琐的终端技术输出，界面更轻量整洁",
              icon: Briefcase,
            },
          ].map((item) => {
            const Icon = item.icon;
            const isSelected = settings.interfaceMode === item.value;
            return (
              <button
                key={item.value}
                type="button"
                onClick={() => update({ interfaceMode: item.value })}
                className={cn(
                  "group relative flex flex-col items-start gap-2.5 rounded-xl border p-4 text-left transition-all cursor-pointer",
                  isSelected
                    ? "border-primary bg-primary/5 shadow-xs ring-1 ring-primary/30 text-foreground"
                    : "border-border/70 bg-surface/20 text-foreground-subtle hover:border-border hover:bg-surface-hover/50 hover:text-foreground",
                )}
              >
                <div className="flex w-full items-center justify-between">
                  <div className="flex items-center gap-2">
                    <div
                      className={cn(
                        "flex size-7 items-center justify-center rounded-md border transition-colors",
                        isSelected
                          ? "border-primary/30 bg-primary/10 text-primary"
                          : "border-border/60 bg-surface text-foreground-subtle group-hover:text-foreground",
                      )}
                    >
                      <Icon className="size-4" />
                    </div>
                    <span className="text-ui-base font-semibold text-foreground">{item.label}</span>
                    <span className="rounded-full bg-surface border border-border/60 px-1.5 py-0.5 text-ui-xs text-foreground-subtle">
                      {item.badge}
                    </span>
                  </div>
                  {isSelected && (
                    <div className="flex size-4 items-center justify-center rounded-full bg-primary text-primary-foreground">
                      <Check className="size-2.5 stroke-[3]" />
                    </div>
                  )}
                </div>
                <p className="text-ui-sm text-foreground-subtle leading-relaxed">{item.desc}</p>
              </button>
            );
          })}
        </div>
      </CardGroup>

      {/* 语言与壁纸 */}
      <CardGroup title="个性化与环境" subtitle="语言首选项与应用背景视觉">
        <SettingRow label="界面语言" hint="影响卡片、通知与系统内置文案的展示语言">
          <Segmented
            value={settings.locale}
            options={[
              { value: "zh-CN", label: "中文", icon: Globe },
              { value: "en-US", label: "English", icon: Globe },
            ]}
            onChange={(locale) => update({ locale })}
          />
        </SettingRow>

        <SettingRow
          label="自定义壁纸"
          badge={
            background.path ? (
              <span className="rounded bg-surface px-1.5 py-0.5 text-ui-xs text-foreground-subtle border border-border/60">
                {isBackgroundVideo(background.path) ? "动态视频" : "静态图片"}
              </span>
            ) : undefined
          }
          hint={
            background.path
              ? `已启用：${background.path.split("/").at(-1)}`
              : "支持图片与视频背景（视频将静音循环播放）"
          }
        >
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => void pickBackground()}>
              <FolderOpen className="size-3.5 mr-1 text-foreground-subtle" />
              {background.path ? "更换壁纸" : "选择文件"}
            </Button>
            {background.path && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => updateBackground({ path: "" })}
                className="text-destructive hover:bg-destructive/10"
              >
                <Trash2 className="size-3.5 mr-1" />
                清除
              </Button>
            )}
          </div>
        </SettingRow>

        {background.path && (
          <div className="flex flex-col gap-3 bg-surface/30 px-4 py-3.5 border-t border-border/40">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-ui-xs font-medium text-foreground-subtle">
                <Sliders className="size-3.5" />
                <span>壁纸视觉特效微调</span>
              </div>
              <span className="text-ui-xs text-foreground-subtle">调节壁纸效果，阅读区域保留半透明底色</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {sliders.map(({ key, label, max, unit }) => (
                <div key={key} className="flex flex-col gap-1.5 rounded-lg border border-border/50 bg-background/50 p-2.5">
                  <div className="flex items-center justify-between text-ui-sm">
                    <span className="text-foreground">{label}</span>
                    <span className="font-mono text-ui-xs text-foreground-subtle tabular-nums font-semibold">
                      {background[key]}
                      {unit}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={max}
                    value={background[key]}
                    onChange={(event) => updateBackground({ [key]: Number(event.target.value) })}
                    className="h-1.5 w-full cursor-pointer appearance-none rounded-lg bg-surface-hover accent-primary"
                  />
                </div>
              ))}
            </div>
          </div>
        )}
      </CardGroup>

      <CardGroup title="会话标签页" subtitle="控制重启 HCode 时的标签页恢复策略">
        <SettingRow
          label="启动时恢复会话标签"
          hint="重新打开 HCode 时，是否恢复上次关闭前打开的会话标签"
        >
          <Segmented
            value={settings.tabRestoreMode}
            options={[
              { value: "ask", label: "每次询问" },
              { value: "never", label: "不恢复" },
              { value: "always", label: "恢复" },
            ]}
            onChange={(tabRestoreMode) => update({ tabRestoreMode })}
          />
        </SettingRow>
      </CardGroup>

      <CardGroup title="系统策略" subtitle="长时间任务执行时的硬件唤醒">
        <ToggleRow
          label="运行任务时阻止休眠"
          hint="当有代码会话正在执行后台任务时，保持系统唤醒，防止网络连接中断或执行停滞"
          checked={settings.preventSleepWhileRunning}
          onChange={(preventSleepWhileRunning) => update({ preventSleepWhileRunning })}
        />
      </CardGroup>
    </div>
  );
}

function AgentSection({ kind }: { kind: AgentKind }) {
  const settings = useAppStore((state) => state.settings);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const status = useAppStore((state) => state.agentStatuses?.find((item) => item.kind === kind));
  const models = useAppStore((state) => state.models[kind]) ?? AGENTS[kind].models;
  const loadModels = useAppStore((state) => state.loadModels);
  const modelError = useAppStore((state) => state.modelErrors[kind]);
  const waitingForBridge = kind === "dsh" && !status?.found;
  const harnessHost = kind === "dsh" ? status?.path : undefined;
  const modelsLoading = useAppStore((state) => state.modelsLoading[kind]);
  const open = useAppStore((state) => state.settingsOpen);
  const [path, setPath] = useState(settings.agentPaths[kind]);
  const [saved, setSaved] = useState(false);
  const agent = AGENTS[kind];
  const followLastModel = settings.defaultModelModes[kind] === "lastSelected";
  const defaultModel = getDefaultModel(settings, kind);
  const defaultModelLabel =
    models.find((item) => item.value === defaultModel)?.label ??
    (kind === "agy" ? agyModelDisplayLabel(models, defaultModel) : undefined) ??
    (defaultModel || "CLI 默认模型");
  const fixedDefaultModel =
    kind === "agy"
      ? normalizeAgyModelSelection(models, settings.defaultModels[kind], "").model
      : settings.defaultModels[kind];

  useEffect(() => {
    if (open) {
      setPath(settings.agentPaths[kind]);
      if (!waitingForBridge) void loadModels(kind, kind === "dsh");
    }
  }, [open, kind, settings.agentPaths, loadModels, waitingForBridge, harnessHost]);

  const handleSave = async () => {
    await updateSettings({ agentPaths: { [kind]: path.trim() } });
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  };

  const handleResetPath = async () => {
    setPath("");
    await updateSettings({ agentPaths: { [kind]: "" } });
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  };

  return (
    <div className="rounded-xl border border-border/70 bg-card/40 p-4 transition-all hover:border-border flex flex-col gap-4 shadow-2xs">
      {/* 头部：Badge、名称、命令行、状态标签 */}
      <div className="flex items-center justify-between gap-3 border-b border-border/50 pb-3">
        <div className="flex items-center gap-2.5">
          <AgentBadge agent={kind} className={cn("size-5", status?.found === false && "opacity-40")} />
          <span className="text-ui-base font-semibold text-foreground">{agent.name}</span>
          <span className="rounded bg-surface px-1.5 py-0.5 font-mono text-ui-xs text-foreground-subtle border border-border/60">
            {agent.command}
          </span>
        </div>
        <div>
          {!status ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-border/50 bg-surface px-2.5 py-0.5 text-ui-xs text-foreground-subtle">
              <Loader2 className="size-3 animate-spin text-foreground-subtle" />
              正在检测…
            </span>
          ) : status.found ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/20 bg-emerald-500/10 px-2.5 py-0.5 text-ui-xs font-medium text-emerald-600 dark:text-emerald-400">
              <CheckCircle2 className="size-3" />
              {kind === "api" ? "已配置" : kind === "dsh" ? `已连接 · ${status.path}` : status.version ? `版本 ${status.version}` : "已安装"}
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-surface px-2.5 py-0.5 text-ui-xs text-foreground-subtle">
              <AlertCircle className="size-3 text-foreground-subtle" />
              {kind === "api" ? "未配置" : kind === "dsh" ? "未连接" : "未安装 / 环境变量未找到"}
            </span>
          )}
        </div>
      </div>

      {/* 默认权限模式 & 默认模型两列 */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`permission-${kind}`} className="text-ui-sm font-medium text-foreground">默认权限模式</label>
          <StyledSelect
            id={`permission-${kind}`}
            value={settings.defaultPermissionModes[kind]}
            onChange={(val) => void updateSettings({ defaultPermissionModes: { [kind]: val } })}
            className="w-full"
          >
            {agent.permissionModes.map((item) => (
              <option key={item.mode} value={item.mode}>
                {item.label} {item.dangerous ? "(⚠️ 放行)" : ""}
              </option>
            ))}
          </StyledSelect>
          {(kind === "api" || kind === "dsh") && (
            <p className="text-ui-xs text-foreground-subtle" role="status">
              {agent.permissionModes.find(item => item.mode === settings.defaultPermissionModes[kind])?.description}
            </p>
          )}
        </div>

        <div className="flex flex-col gap-1.5">
          <label className="text-ui-sm font-medium text-foreground">默认模型</label>
          <StyledSelect
            value={followLastModel ? LAST_SELECTED_MODEL_VALUE : fixedDefaultModel}
            onChange={(val) => void updateSettings(val === LAST_SELECTED_MODEL_VALUE
              ? { defaultModelModes: { [kind]: "lastSelected" } }
              : { defaultModelModes: { [kind]: "fixed" }, defaultModels: { [kind]: val } })}
            className="w-full"
          >
            <option value={LAST_SELECTED_MODEL_VALUE}>沿用上次手动选择</option>
            {!models.some((item) => item.value === fixedDefaultModel) && (
              <option value={fixedDefaultModel}>{fixedDefaultModel || (kind === "api" ? "发送前选择模型" : "CLI 默认模型")}</option>
            )}
            {models.map((item) => (
              <option key={item.value} value={item.value}>
                {item.label}
              </option>
            ))}
          </StyledSelect>
          {followLastModel && <p className="text-ui-xs text-foreground-subtle">新会话沿用聊天框中上次手动选择的模型；当前：{defaultModelLabel}</p>}
          {!waitingForBridge && (
            <>
              {modelError && <p className="text-ui-xs text-destructive">{errorMessage(modelError)}</p>}
              <button type="button" onClick={() => void loadModels(kind, true)} disabled={modelsLoading} className="flex items-center gap-1 self-start text-ui-xs text-foreground-subtle hover:text-foreground disabled:opacity-50">
                <RefreshCw className={cn("size-3", modelsLoading && "animate-spin")} />
                {modelsLoading ? "正在读取模型…" : modelError ? "重试读取模型" : "刷新模型列表"}
              </button>
            </>
          )}
        </div>

        {/* 若为 Claude Code，展示默认思考强度 (Effort) */}
        {kind === "claude" && (
          <div className="flex flex-col gap-1.5 sm:col-span-2">
            <div className="flex items-center gap-1.5">
              <Zap className="size-3.5 text-amber-500" />
              <label className="text-ui-sm font-medium text-foreground">默认思考强度 (Thinking Effort)</label>
            </div>
            <StyledSelect
              value={settings.defaultEfforts[kind] || ""}
              onChange={(val) => void updateSettings({ defaultEfforts: { [kind]: val } })}
              className="w-full"
            >
              <option value="">CLI 默认（自适应）</option>
              <option value="low">低 (low) - 极速响应，耗费额度最少</option>
              <option value="medium">中 (medium) - 日常编码推荐</option>
              <option value="high">高 (high) - 深度架构推演</option>
              <option value="xhigh">极高 (xhigh) - 复杂疑难排查</option>
              <option value="max">极致 (max) - 最大思考预算</option>
            </StyledSelect>
          </div>
        )}
      </div>

      {kind === "claude" && <ClaudeQuotaIpSetting />}

      {kind === "api" ? (
        <Button variant="outline" size="sm" className="self-start" onClick={() => useAppStore.getState().setSettingsOpen(true, "api")}>
          管理模型提供商
        </Button>
      ) : kind === "dsh" ? (
        <HarnessBridgeSetting status={status} />
      ) : (
      <div className="flex flex-col gap-1.5 pt-1">
        <div className="flex items-center justify-between text-ui-xs text-foreground-subtle">
          <span>可执行文件路径（留空将从系统 PATH 自动检测）</span>
          <span className="truncate max-w-[280px]" title={status?.found ? status.path : "未找到"}>
            当前：{status?.found ? status.path : "未找到"}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <input
            value={path}
            onChange={(event) => setPath(event.target.value)}
            placeholder={`例如 /usr/local/bin/${agent.command}`}
            className="h-8 min-w-0 flex-1 rounded-lg border border-input-border bg-input px-2.5 font-mono text-ui-xs text-foreground outline-none transition-colors hover:border-input-border-hover focus:border-input-border-focused"
          />
          {path && (
            <Button
              variant="ghost"
              size="sm"
              onClick={handleResetPath}
              className="text-foreground-subtle hover:text-foreground"
              title="清空并恢复自动寻径"
            >
              <RotateCcw className="size-3.5 mr-1" />
              重置
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={handleSave}
            className={saved ? "border-emerald-500/50 text-emerald-600 dark:text-emerald-400" : ""}
          >
            {saved ? (
              <>
                <Check className="size-3.5 mr-1 text-emerald-600 dark:text-emerald-400" />
                已保存
              </>
            ) : (
              "保存并检测"
            )}
          </Button>
        </div>
      </div>)}
    </div>
  );
}

function AgentsTab() {
  const settings = useAppStore((state) => state.settings);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const refreshAgentStatuses = useAppStore((state) => state.refreshAgentStatuses);
  const [detectingAll, setDetectingAll] = useState(false);

  const handleDetectAll = async () => {
    setDetectingAll(true);
    try {
      await refreshAgentStatuses();
    } finally {
      setDetectingAll(false);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      {/* 默认 CLI 选择卡片 */}
      <CardGroup
        title="新建项目默认智能体"
        subtitle="项目还没有会话时选用的智能体引擎；已有会话的项目沿用上次使用的智能体"
      >
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 p-4">
          {AGENT_KINDS.map((kind) => {
            const isSelected = settings.defaultAgent === kind;
            return (
              <button
                key={kind}
                type="button"
                onClick={() => void updateSettings({ defaultAgent: kind })}
                className={cn(
                  "group relative flex flex-col items-center gap-2 rounded-xl border p-3 transition-all cursor-pointer text-center",
                  isSelected
                    ? "border-primary bg-primary/5 shadow-xs ring-1 ring-primary/30 text-foreground font-semibold"
                    : "border-border/60 bg-surface/20 text-foreground-subtle hover:border-border hover:bg-surface-hover/50 hover:text-foreground",
                )}
              >
                <AgentBadge agent={kind} className="size-6 transition-transform group-hover:scale-105" />
                <span className="text-ui-sm truncate w-full">{AGENTS[kind].name}</span>
                {isSelected && (
                  <div className="absolute top-1.5 right-1.5 flex size-3.5 items-center justify-center rounded-full bg-primary text-primary-foreground">
                    <Check className="size-2 stroke-[3]" />
                  </div>
                )}
              </button>
            );
          })}
        </div>
      </CardGroup>

      {/* 各 Agent 独立详细卡片 */}
      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between px-1">
          <div>
            <h3 className="text-ui-base font-semibold text-foreground">智能体独立配置</h3>
            <p className="text-ui-xs text-foreground-subtle">
              配置调用权限、默认模型、Harness 连接和 API 渠道
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={detectingAll}
            onClick={handleDetectAll}
            className="shrink-0"
          >
            <RefreshCw className={cn("size-3.5 mr-1.5", detectingAll && "animate-spin")} />
            {detectingAll ? "检测中…" : "刷新全部检测"}
          </Button>
        </div>
        <div className="flex flex-col gap-4">
          {AGENT_KINDS.map((kind) => (
            <AgentSection key={kind} kind={kind} />
          ))}
        </div>
      </div>

      <CardGroup title="AI 委派" subtitle="普通对话调用其他 AI 的能力，默认关闭">
        <ToggleRow
          label="允许普通对话跨 AI 委派"
          hint="Claude、Codex、Antigravity、自定义 API（仅对话除外）和 Harness（桥接 0.1.5 起）可发起委派。仅完全放行的主会话可指派 Harness。API 子会话受主会话与 API 默认权限限制。任务和工具结果可能发送给其他提供商并产生费用。Codex 需新建会话使变更生效，其他会话从下一轮起生效。"
          checked={settings.agentDelegation}
          onChange={(agentDelegation) => void updateSettings({ agentDelegation })}
        />
      </CardGroup>
    </div>
  );
}

function MemoryTab() {
  const { intl } = useZCodeIntl();
  return (
    <CardGroup title={intl.formatMessage({ id: 'memory.title' })} subtitle={intl.formatMessage({ id: 'memory.subtitle' })}>
      <MemorySection />
    </CardGroup>
  );
}

function NotificationsTab() {
  const settings = useAppStore((state) => state.settings);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const sound = settings.notificationSound;
  const [playingEvent, setPlayingEvent] = useState<NotificationEvent | null>(null);

  const update = (patch: SettingsPatch) => void updateSettings(patch);

  const handlePlay = async (event: NotificationEvent) => {
    setPlayingEvent(event);
    try {
      await playNotificationSound(settings, event);
    } finally {
      setTimeout(() => setPlayingEvent(null), 1000);
    }
  };

  const pickCustom = async (event: NotificationEvent) => {
    const path = await hcode.invoke("app:pickAudio");
    if (path) await updateSettings({ customSounds: { ...settings.customSounds, [event]: path } });
  };

  return (
    <div className="flex flex-col gap-6">
      <CardGroup title="桌面通知" subtitle="配置任务状态的系统提醒">
        <ToggleRow
          label="桌面系统通知"
          hint="HCode 处于后台时，任务启动、执行完毕、运行报错或需手动审批时发送桌面弹窗"
          checked={settings.notifyOnFinish}
          onChange={(notifyOnFinish) => update({ notifyOnFinish })}
        />
        <ToggleRow
          label="后台任务悬浮窗"
          hint="HCode 处于后台且有任务运行或等待审批时，在屏幕右上角显示悬浮窗，点击任务可回到对应会话"
          checked={settings.floatingIndicator}
          onChange={(floatingIndicator) => update({ floatingIndicator })}
        />
      </CardGroup>

      <CardGroup title="子会话通知" subtitle="控制跨 AI 委派与协作子会话的通知提醒，默认关闭">
        <ToggleRow
          label="开启子会话通知"
          hint="开启后，跨 AI 委派与协作子会话完成或出错时也会发送通知（涵盖桌面通知、微信通知、GTools 云推送与通知事件流）；关闭时仅屏蔽完成和出错，等待审批仍会通知"
          checked={settings.notifySubSessions}
          onChange={(notifySubSessions) => update({ notifySubSessions })}
        />
      </CardGroup>

      <WeixinNotifyCard />

      {/* 通知音效卡片 */}
      {settings.notifyOnFinish && (
        <CardGroup title="声音与提示" subtitle="配置事件通知的音频方案与各事件专属提示音">
          <SettingRow label="提示音方案" hint="内置语音为潇潇男声；也可使用系统默认声或自定义音频">
            <Segmented
              value={sound}
              options={NOTIFICATION_SOUND_OPTIONS}
              onChange={(notificationSound) => void updateSettings({ notificationSound })}
            />
          </SettingRow>

          {isBuiltinSound(sound) && (
            <div className="flex flex-col divide-y divide-border/50 bg-surface/20">
              {NOTIFICATION_EVENTS.map(({ value: event, label }) => (
                <div key={event} className="flex items-center justify-between px-4 py-3">
                  <div className="flex items-center gap-2">
                    <Volume2 className="size-4 text-foreground-subtle" />
                    <span className="text-ui-base text-foreground font-medium">{label}</span>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={playingEvent === event}
                    onClick={() => void handlePlay(event)}
                  >
                    <Play className={cn("size-3.5 mr-1 text-foreground-subtle", playingEvent === event && "text-primary animate-pulse")} />
                    {playingEvent === event ? "正在播放…" : "试听"}
                  </Button>
                </div>
              ))}
            </div>
          )}

          {sound === "custom" && (
            <div className="flex flex-col divide-y divide-border/50 bg-surface/20">
              {NOTIFICATION_EVENTS.map(({ value: event, label }) => {
                const path = settings.customSounds[event];
                return (
                  <div key={event} className="flex items-center justify-between gap-4 px-4 py-3">
                    <div className="flex min-w-0 flex-col">
                      <span className="text-ui-base font-medium text-foreground">{label}</span>
                      <span className="text-ui-xs text-foreground-subtle truncate max-w-[280px]">
                        {path ? path.split("/").at(-1) : "未设置（沿用系统提示音）"}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <Button variant="outline" size="sm" onClick={() => void pickCustom(event)}>
                        <FolderOpen className="size-3.5 mr-1 text-foreground-subtle" />
                        选择文件
                      </Button>
                      {path && (
                        <>
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={playingEvent === event}
                            onClick={() => void handlePlay(event)}
                          >
                            <Play className={cn("size-3.5 mr-1 text-foreground-subtle", playingEvent === event && "text-primary animate-pulse")} />
                            {playingEvent === event ? "正在播放…" : "试听"}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() =>
                              void updateSettings({ customSounds: { ...settings.customSounds, [event]: "" } })
                            }
                            className="text-destructive hover:bg-destructive/10"
                          >
                            <Trash2 className="size-3.5" />
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardGroup>
      )}
    </div>
  );
}

function ShortcutsTab() {
  const overrides = useAppStore((state) => state.settings.shortcuts);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const [recording, setRecording] = useState<string | null>(null);
  const [error, setError] = useState("");
  const isMac = hcode.platform === "darwin";
  const binding = (entry: ShortcutDefinition) => overrides[shortcutId(entry)] ?? (isMac ? entry.accelerator : entry.accelerator.replace("Command+", "Control+"));
  const save = (entry: ShortcutDefinition, value: string | null) => {
    const next = { ...overrides };
    if (value === null) delete next[shortcutId(entry)];
    else next[shortcutId(entry)] = value;
    void updateSettings({ shortcuts: next });
    setRecording(null);
    setError("");
  };
  const record = (event: React.KeyboardEvent, entry: ShortcutDefinition) => {
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") { setRecording(null); setError(""); return; }
    if (["Meta", "Control", "Alt", "Shift"].includes(event.key)) return;
    const value = shortcutFromEvent(event);
    if (!value) { setError("请按下包含 Command、Control 或 Option 的字母、数字或逗号组合键"); return; }
    const reserved = isMac
      ? ["Command+Q", "Command+H", "Command+M", "Command+C", "Command+V", "Command+X", "Command+Z", "Command+Shift+Z", "Command+A", "Control+T"]
      : ["Control+C", "Control+V", "Control+X", "Control+Z", "Control+A", "Control+T"];
    if (reserved.includes(value)) { setError("该组合键用于系统或文本编辑，请选择其他按键"); return; }
    const conflict = APP_SHORTCUTS.find((other) => shortcutId(other) !== shortcutId(entry) && binding(other) === value);
    if (conflict) { setError(`该组合键已用于「${conflict.label}」`); return; }
    save(entry, value);
  };
  return (
    <div className="flex flex-col gap-6">
      {!recording && error && <p role="alert" className="text-ui-sm text-destructive">{error}</p>}
      <CardGroup title="键盘快捷键" subtitle="点击快捷键后按下新组合，按 Esc 取消。修改立即生效。" extra={
        <Button variant="outline" size="sm" onClick={() => { void updateSettings({ shortcuts: {} }); setRecording(null); setError(""); }}>
          <RotateCcw className="size-3.5 mr-1" />全部恢复默认
        </Button>
      }>
        {APP_SHORTCUTS.map((entry) => {
          const id = shortcutId(entry);
          const editing = recording === id;
          return (
            <div key={id} className="px-4 py-3">
              <div className="flex items-center justify-between gap-3">
                <span className="text-ui-base font-medium">{entry.label}</span>
                <div className="flex items-center gap-2">
                  {overrides[id] && <Button variant="ghost" size="sm" aria-label={`恢复${entry.label}的默认快捷键`} onClick={() => {
                    const defaultValue = isMac ? entry.accelerator : entry.accelerator.replace("Command+", "Control+");
                    const conflict = APP_SHORTCUTS.find((other) => shortcutId(other) !== id && binding(other) === defaultValue);
                    if (conflict) { setRecording(null); setError(`默认组合键已用于「${conflict.label}」，请先修改该快捷键`); }
                    else save(entry, null);
                  }}><RotateCcw className="size-3.5" /></Button>}
                  <button type="button" aria-label={`修改${entry.label}的快捷键`} onClick={() => { setRecording(id); setError(""); }} onKeyDown={(event) => { if (editing) record(event, entry); }} onBlur={() => { if (editing) { setRecording(null); setError(""); } }} className={cn("min-w-28 rounded-md border px-3 py-1.5 text-ui-sm", editing ? "border-primary text-primary" : "border-border bg-surface hover:bg-surface-hover")}>
                    {editing ? "按下组合键…" : formatShortcut(binding(entry))}
                  </button>
                </div>
              </div>
              {editing && error && <p role="alert" className="mt-2 text-ui-xs text-destructive">{error}</p>}
            </div>
          );
        })}
      </CardGroup>
    </div>
  );
}

const REMOTE_STATE_LABEL = { off: "已关闭", starting: "启动中", listening: "运行中", error: "出错" } as const;
const TUNNEL_STATE_LABEL = { off: "未启用", connecting: "连接中", connected: "已连接", error: "出错" } as const;
const REMOTE_INPUT_CLASS = "h-8 rounded-lg border border-input-border bg-input px-2.5 font-mono text-ui-xs text-foreground outline-none transition-colors hover:border-input-border-hover focus:border-input-border-focused";

/** 失焦或回车时提交，避免每输入一个字符就重启隧道。 */
const WEIXIN_STATE_LABEL: Record<WeixinNotifyStatus["state"], string> = {
  loggedOut: "未登录",
  waiting: "等待激活",
  ready: "已连接",
};

const WEIXIN_STATE_HINT: Record<WeixinNotifyStatus["state"], string> = {
  loggedOut: "用微信扫码登录通知机器人",
  waiting: "已登录。请在微信里给机器人发任意一条消息完成激活",
  ready: "任务完成、运行出错或等待审批时推送到微信",
};

const WEIXIN_LOGIN_LABEL: Record<NonNullable<WeixinNotifyStatus["login"]>["status"], string> = {
  pending: "请用微信扫描二维码",
  scanned: "已扫码，请在手机上确认登录",
  expired: "二维码已过期，请重新获取",
  error: "登录失败",
};

/** 微信通知：开关默认关闭；开启后扫码登录，再在微信给机器人发一条消息即可接收推送。 */
function WeixinNotifyCard() {
  const enabled = useAppStore((state) => state.settings.weixinNotify);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const [status, setStatus] = useState<WeixinNotifyStatus | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const qrUrl = status?.login?.qrUrl;

  useEffect(() => {
    let alive = true;
    void hcode.invoke("weixin:status").then((value) => { if (alive) setStatus(value); });
    const off = hcode.on("weixin:status", setStatus);
    return () => {
      alive = false;
      off();
    };
  }, []);

  useEffect(() => {
    setQrDataUrl(null);
    if (!qrUrl) return;
    let alive = true;
    void QRCode.toDataURL(qrUrl, { margin: 1, width: 200 })
      .then((url) => { if (alive) setQrDataUrl(url); })
      .catch(() => {});
    return () => { alive = false; };
  }, [qrUrl]);

  const run = async (action: () => Promise<void>, success?: string) => {
    setBusy(true);
    try {
      await action();
      if (success) toast(success);
    } catch (error) {
      toast(errorMessage(error), { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };
  const login = () => run(() => hcode.invoke("weixin:login"));
  const state = status?.state ?? "loggedOut";
  const loginStatus = status?.login?.status;

  return (
    <CardGroup title="微信通知" subtitle="任务完成、运行出错或等待审批时推送到你的微信。默认关闭；推送内容含项目名、会话标题和回复开头，经微信服务器发送">
      <ToggleRow
        label="启用微信通知"
        hint="不论 HCode 是否在前台都会推送；关闭后停止接收和推送，登录信息保留"
        checked={enabled}
        onChange={(weixinNotify) => void updateSettings({ weixinNotify })}
      />
      {enabled && (
        <>
          <SettingRow label="状态" hint={status?.error ?? WEIXIN_STATE_HINT[state]}>
            <span className="text-ui-sm text-foreground-subtle">{status ? WEIXIN_STATE_LABEL[state] : "…"}</span>
            {state === "ready" && (
              <Button variant="outline" size="sm" disabled={busy} onClick={() => void run(() => hcode.invoke("weixin:test"), "测试消息已发送")}>
                发送测试
              </Button>
            )}
            <Button variant="outline" size="sm" disabled={busy || loginStatus === "pending" || loginStatus === "scanned"} onClick={() => void login()}>
              <RefreshCw className="size-3.5 mr-1" />
              {state === "loggedOut" ? "扫码登录" : "重新扫码"}
            </Button>
            {state !== "loggedOut" && (
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => void run(() => hcode.invoke("weixin:logout"))} className="text-destructive hover:bg-destructive/10">
                退出登录
              </Button>
            )}
          </SettingRow>
          {status?.login && (
            <div className="flex items-center gap-4 px-4 py-3.5">
              {qrDataUrl && (loginStatus === "pending" || loginStatus === "scanned") ? (
                <img src={qrDataUrl} alt="微信登录二维码" className="size-36 rounded-lg bg-white p-1" />
              ) : null}
              <div className="flex flex-col gap-1">
                <span className="text-ui-base font-medium text-foreground">{WEIXIN_LOGIN_LABEL[status.login.status]}</span>
                {status.login.message && <span className="text-ui-sm text-foreground-subtle">{status.login.message}</span>}
                <span className="text-ui-sm text-foreground-subtle">登录后在微信里给机器人发任意一条消息，之后的通知只发给这个人</span>
              </div>
            </div>
          )}
        </>
      )}
    </CardGroup>
  );
}

function CommitInput({ value, onCommit, placeholder, className }: { value: string; onCommit: (value: string) => void; placeholder?: string; className?: string }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => { if (draft.trim() !== value) onCommit(draft.trim()); };
  return (
    <input
      value={draft}
      spellCheck={false}
      autoCapitalize="off"
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => { if (event.key === "Enter") commit(); }}
      placeholder={placeholder}
      className={cn(REMOTE_INPUT_CLASS, className)}
    />
  );
}

/** 直连用的 STUN 服务。留空恢复默认；格式不对时保留输入并提示，不写入设置。 */
function StunRow({ value, onCommit }: { value: string; onCommit: (value: string) => void }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const parsed = draft.trim() ? parseStun(draft) : "";
  const commit = () => {
    if (parsed === undefined) return;
    setDraft(parsed);
    if (parsed !== value) onCommit(parsed);
  };
  return (
    <SettingRow
      label="STUN 地址"
      hint={parsed === undefined
        ? "请填写域名或 IP，可加端口，例如 stun.example.com:3478"
        : "用于设备直连，留空使用默认服务。代理开启 fake-ip 时请填 IP；网页重新连接后生效"}
    >
      <input
        value={draft}
        spellCheck={false}
        autoCapitalize="off"
        aria-label="STUN 地址"
        aria-invalid={parsed === undefined}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => { if (event.key === "Enter") commit(); }}
        placeholder={DIRECT_STUN.replace("stun:", "")}
        className={cn(REMOTE_INPUT_CLASS, "w-56", parsed === undefined && "border-destructive")}
      />
    </SettingRow>
  );
}

/** 访问口令与订阅令牌共用：默认隐藏，显示或复制时才从主进程读取；重新生成后立即替换显示值。 */
function RemoteTokenRow({ label, readChannel, regenerateChannel }: {
  label: string;
  readChannel: "remote:token" | "remote:notificationToken";
  regenerateChannel: "remote:regenerateToken" | "remote:regenerateNotificationToken";
}) {
  const [token, setToken] = useState<string | null>(null);
  const [showToken, setShowToken] = useState(false);
  const loadToken = async (): Promise<string> => {
    if (token) return token;
    const value = await hcode.invoke(readChannel);
    setToken(value);
    return value;
  };
  return (
    <SettingRow label={label} hint={showToken && token ? undefined : "已加密保存在本机钥匙串中"}>
      {showToken && token ? <span className="max-w-56 truncate font-mono text-ui-xs text-foreground">{token}</span> : null}
      <Button variant="ghost" size="sm" aria-label={showToken ? `隐藏${label}` : `显示${label}`} onClick={async () => { if (!showToken) await loadToken(); setShowToken(!showToken); }}>
        {showToken ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
      </Button>
      <Button variant="outline" size="sm" onClick={async () => void hcode.invoke("app:copyText", await loadToken())}>
        <Copy className="size-3.5 mr-1" />
        复制
      </Button>
      <Button variant="outline" size="sm" onClick={async () => setToken(await hcode.invoke(regenerateChannel))}>
        <RefreshCw className="size-3.5 mr-1" />
        重新生成
      </Button>
    </SettingRow>
  );
}

function RemoteTab() {
  const settings = useAppStore((state) => state.settings.remoteControl);
  const updateSettings = useAppStore((state) => state.updateSettings);
  const status = useRemoteStatus();
  const [port, setPort] = useState(String(settings.localPort || ""));
  const [pairingBusy, setPairingBusy] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const mode = settings.mode === "cloud" ? "cloud" : "ssh";
  const cloud = status?.cloud;
  const pairing = cloud?.pairing;
  const qrUrl = pairing?.status === "pending" ? pairing.qrUrl : undefined;

  useEffect(() => {
    if (!qrUrl) {
      setQrDataUrl(null);
      return;
    }
    let alive = true;
    void QRCode.toDataURL(qrUrl, { margin: 1, width: 180 })
      .then((url) => { if (alive) setQrDataUrl(url); })
      .catch(() => { if (alive) setQrDataUrl(null); });
    return () => { alive = false; };
  }, [qrUrl]);

  const savePort = () => {
    const value = port.trim() ? Number(port) : 0;
    if (!Number.isInteger(value) || value < 0 || value > 65535) {
      setPort(String(settings.localPort || ""));
      return;
    }
    if (value !== settings.localPort) void updateSettings({ remoteControl: { localPort: value } });
  };

  const startPairing = async () => {
    setPairingBusy(true);
    try {
      await hcode.invoke("remote:cloudStartPairing");
    } finally {
      setPairingBusy(false);
    }
  };

  const cancelPairing = () => {
    void hcode.invoke("remote:cloudCancelPairing");
  };

  const unbindCloud = () => {
    void hcode.invoke("remote:cloudUnbind");
  };

  return (
    <div className="flex flex-col gap-6">
      <CardGroup title="远程操控" subtitle="手机经 HTTPS 访问这台电脑上的 HCode；Agent 仍在本机运行。默认关闭">
        <ToggleRow
          label="启用远程操控"
          hint="开启后在本机回环地址启动服务；关闭时立即断开所有远程连接"
          checked={settings.enabled}
          onChange={(enabled) => void updateSettings({ remoteControl: { enabled } })}
        />
        <SettingRow label="连接方式" hint="GTools 云中继支持扫码免配置绑定多台电脑；原有自建服务器继续使用 SSH 反向隧道">
          <div className="inline-flex rounded-lg border border-border bg-surface/60 p-0.5 text-ui-xs">
            <button
              type="button"
              onClick={() => void updateSettings({ remoteControl: { mode: "cloud" } })}
              className={cn(
                "rounded-md px-2.5 py-1 transition-colors",
                mode === "cloud" ? "bg-background font-medium text-foreground shadow-2xs" : "text-foreground-subtle hover:text-foreground",
              )}
            >
              GTools 云中继
            </button>
            <button
              type="button"
              onClick={() => void updateSettings({ remoteControl: { mode: "ssh" } })}
              className={cn(
                "rounded-md px-2.5 py-1 transition-colors",
                mode === "ssh" ? "bg-background font-medium text-foreground shadow-2xs" : "text-foreground-subtle hover:text-foreground",
              )}
            >
              SSH 反向隧道
            </button>
          </div>
        </SettingRow>
        <SettingRow
          label="状态"
          hint={status?.error ?? (status?.state === "listening" ? `本机地址 http://127.0.0.1:${status.port}/ · 在线 ${status.clients} 个连接` : undefined)}
        >
          <span className="text-ui-sm text-foreground-subtle">{status ? REMOTE_STATE_LABEL[status.state] : "…"}</span>
        </SettingRow>
        <SettingRow label="本地端口" hint="留空或 0 表示每次启动随机分配；修改后服务会重启">
          <input
            value={port}
            inputMode="numeric"
            onChange={(event) => setPort(event.target.value.replace(/\D/g, ""))}
            onBlur={savePort}
            onKeyDown={(event) => { if (event.key === "Enter") savePort(); }}
            placeholder="随机"
            className={cn(REMOTE_INPUT_CLASS, "w-24")}
          />
        </SettingRow>
      </CardGroup>

      {mode === "cloud" ? (
        <CardGroup
          title="GTools 云中继"
          subtitle="无需配置 SSH 密钥与端口：在 GTools 手机端扫码或输入 6 位配对码即可绑定（每个 GTools 账号最多绑定 3 台电脑）"
        >
          <SettingRow label="中继地址" hint="默认使用 GTools 官方云中继，可按需修改">
            <CommitInput
              value={settings.cloudGatewayUrl ?? "https://hcode.codelink.ltd"}
              placeholder="https://hcode.codelink.ltd"
              className="w-56"
              onCommit={(cloudGatewayUrl) => void updateSettings({ remoteControl: { cloudGatewayUrl } })}
            />
          </SettingRow>
          <StunRow
            value={settings.directStun ?? ""}
            onCommit={(directStun) => void updateSettings({ remoteControl: { directStun } })}
          />

          {cloud?.bound ? (
            <>
              <SettingRow label="已绑定设备" hint={`节点 ID：${cloud.nodeId ?? settings.cloudNodeId}`}>
                <div className="flex items-center gap-2">
                  <span className="text-ui-sm font-medium text-foreground">{cloud.nodeName ?? (settings.cloudNodeName || "My Mac")}</span>
                  <button
                    type="button"
                    onClick={unbindCloud}
                    className="rounded-md border border-border px-2.5 py-1 text-ui-xs text-destructive hover:bg-destructive/10 transition-colors"
                  >
                    解除绑定
                  </button>
                </div>
              </SettingRow>
              <SettingRow
                label="中继状态"
                hint={status?.tunnel.error ?? (status?.tunnel.state === "connected" ? "合盖或休眠会断开，接电源并保持唤醒可持续使用" : undefined)}
              >
                <span className="text-ui-sm text-foreground-subtle">{status ? TUNNEL_STATE_LABEL[status.tunnel.state] : "…"}</span>
              </SettingRow>
              <ToggleRow
                label="推送任务通知到 GTools"
                hint="任务完成、出错或等待审批时，经云中继转发到绑定该电脑的 GTools 账号"
                checked={settings.cloudNotifications ?? true}
                onChange={(cloudNotifications) => void updateSettings({ remoteControl: { cloudNotifications } })}
              />
            </>
          ) : (
            <div className="flex flex-col gap-3 px-4 py-3">
              <div className="flex items-center justify-between gap-3">
                <div className="flex flex-col">
                  <span className="text-ui-sm font-medium text-foreground">绑定到 GTools 账号</span>
                  <span className="text-ui-xs text-foreground-subtle">
                    {pairing?.status === "pending"
                      ? "请在 5 分钟内打开 GTools 手机端「HCode 远程 → 添加电脑」扫码或输入配对码"
                      : pairing?.error ?? "未绑定。扫码绑定会自动同步本机访问口令到你的账号"}
                  </span>
                </div>
                {pairing?.status === "pending" ? (
                  <button
                    type="button"
                    onClick={cancelPairing}
                    className="rounded-md border border-border px-3 py-1.5 text-ui-xs text-foreground-subtle hover:text-foreground transition-colors"
                  >
                    取消配对
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={pairingBusy}
                    onClick={() => void startPairing()}
                    className="rounded-md bg-primary px-3 py-1.5 text-ui-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50 transition-opacity"
                  >
                    {pairingBusy ? "生成中…" : "生成配对码"}
                  </button>
                )}
              </div>

              {pairing?.status === "pending" && pairing.code && (
                <div className="flex flex-wrap items-center gap-5 rounded-xl border border-border/80 bg-surface/40 p-4">
                  {qrDataUrl && (
                    <img
                      src={qrDataUrl}
                      alt="GTools 绑定二维码"
                      className="size-36 rounded-lg border border-border bg-white p-1.5"
                    />
                  )}
                  <div className="flex flex-col gap-1.5">
                    <span className="text-ui-xs text-foreground-subtle">6 位配对码</span>
                    <span className="font-mono text-2xl font-semibold tracking-[0.25em] text-foreground select-all">
                      {pairing.code}
                    </span>
                    <span className="text-ui-xs text-foreground-subtle">
                      手机扫码免输口令；手动输入配对码时可在手机端再粘贴下方访问口令
                    </span>
                  </div>
                </div>
              )}
            </div>
          )}
        </CardGroup>
      ) : (
        <CardGroup title="SSH 反向隧道" subtitle="本机主动连到服务器，把服务器上的监听地址转发到本地服务。服务器地址、用户和私钥写在 ~/.ssh/config 中">
          <SettingRow label="SSH 主机别名" hint="~/.ssh/config 中的 Host 名称；两项都留空则只在本机监听">
            <CommitInput value={settings.sshHost} placeholder="Host 别名" className="w-48" onCommit={(sshHost) => void updateSettings({ remoteControl: { sshHost } })} />
          </SettingRow>
          <SettingRow label="服务器监听地址" hint="服务器上反向转发的 地址:端口，需与服务器 nginx 配置一致">
            <CommitInput value={settings.remoteBind} placeholder="地址:端口" className="w-48" onCommit={(remoteBind) => void updateSettings({ remoteControl: { remoteBind } })} />
          </SettingRow>
          <SettingRow label="隧道状态" hint={status?.tunnel.error ?? (status?.tunnel.state === "connected" ? "合盖或休眠会断开，接电源并保持唤醒可持续使用" : undefined)}>
            <span className="text-ui-sm text-foreground-subtle">{status ? TUNNEL_STATE_LABEL[status.tunnel.state] : "…"}</span>
          </SettingRow>
        </CardGroup>
      )}

      <CardGroup title="访问口令" subtitle="手机登录时输入；不要分享。重新生成后已登录的设备需要重新登录">
        <RemoteTokenRow label="口令" readChannel="remote:token" regenerateChannel="remote:regenerateToken" />
      </CardGroup>

      {mode === "ssh" && (
        <CardGroup title="通知订阅" subtitle="供你自己的服务器经隧道订阅任务完成、出错、等待审批的摘要，再推送到手机。摘要包含项目名和会话标题，不含完整对话、命令参数或错误详情；订阅令牌只能读事件，不能登录或操作">
          <ToggleRow
            label="允许订阅通知事件"
            hint="接口 GET /api/notifications/stream，需随远程操控一起开启；关闭后立即断开订阅"
            checked={settings.notificationFeed}
            onChange={(notificationFeed) => void updateSettings({ remoteControl: { notificationFeed } })}
          />
          <SettingRow label="订阅状态">
            <span className="text-ui-sm text-foreground-subtle">{status ? `在线 ${status.notificationSubscribers} 个订阅` : "…"}</span>
          </SettingRow>
          <RemoteTokenRow label="订阅令牌" readChannel="remote:notificationToken" regenerateChannel="remote:regenerateNotificationToken" />
        </CardGroup>
      )}
    </div>
  );
}

export function SettingsDialog() {
  const open = useAppStore((state) => state.settingsOpen);
  const setOpen = useAppStore((state) => state.setSettingsOpen);
  const tab = useAppStore((state) => state.settingsTab);
  const [searchQuery, setSearchQuery] = useState("");



  const matchesTab = (tabId: SettingsTab) => {
    if (!searchQuery.trim()) return true;
    const lower = searchQuery.trim().toLowerCase();
    return TAB_KEYWORDS[tabId]?.some((kw) => kw.includes(lower) || lower.includes(kw));
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="flex h-[min(740px,90vh)] w-[calc(100vw-3rem)] max-w-4xl min-w-0 flex-col gap-0 p-0 overflow-hidden rounded-2xl border border-border bg-background shadow-2xl">
        {/* 对话框顶栏 */}
        <DialogHeader className="flex flex-row items-center justify-between border-b border-border/70 px-6 py-4 shrink-0 bg-surface/20">
          <div className="flex items-center gap-3">
            <div className="flex size-9 items-center justify-center rounded-xl border border-border/80 bg-surface shadow-2xs">
              <Sparkles className="size-4.5 text-primary" />
            </div>
            <div className="flex flex-col">
              <DialogTitle className="text-base font-semibold text-foreground">偏好设置</DialogTitle>
              <DialogDescription className="text-ui-xs text-foreground-subtle">
                定制 HCode 的界面外观、CLI 智能体运行模式与 MCP 扩展生态
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        {/* 主体两栏布局：左侧导航 + 右侧内容 */}
        <div className="flex flex-1 min-h-0 overflow-hidden">
          {/* 左侧垂直导航栏 */}
          <nav className="w-52 shrink-0 overflow-y-auto border-r border-border/60 bg-surface/30 p-3 flex flex-col justify-between select-none">
            <div className="flex flex-col gap-2">
              {/* 搜索框 */}
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-foreground-subtle" />
                <input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索设置项..."
                  className="h-8 w-full rounded-lg border border-input-border bg-input pl-8 pr-7 text-ui-xs text-foreground outline-none transition-colors hover:border-input-border-hover focus:border-input-border-focused"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery("")}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-foreground-subtle hover:text-foreground cursor-pointer"
                  >
                    <X className="size-3" />
                  </button>
                )}
              </div>

              {/* 导航按钮列表 */}
              <div className="flex flex-col gap-1 pt-1">
                {NAV_ITEMS.map((item) => {
                  if (item.id === "hcodeCli" && isRemote) return null;
                  const Icon = item.icon;
                  const active = tab === item.id;
                  const isMatch = matchesTab(item.id);
                  return (
                    <button
                      key={item.id}
                      aria-current={active ? "page" : undefined}
                      type="button"
                      onClick={() => setOpen(true, item.id)}
                      className={cn(
                        "flex items-center justify-between rounded-xl px-3 py-2.5 text-ui-base transition-all text-left cursor-pointer",
                        active
                          ? "bg-primary text-primary-foreground font-semibold shadow-2xs"
                          : "text-foreground-subtle hover:bg-surface-hover hover:text-foreground font-medium",
                        !isMatch && searchQuery.trim() && "opacity-40",
                      )}
                    >
                      <div className="flex items-center gap-3">
                        <Icon className="size-4 shrink-0" />
                        <span>{item.label}</span>
                      </div>
                      {searchQuery.trim() && isMatch && (
                        <span className="size-1.5 rounded-full bg-emerald-500 shrink-0" />
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="px-3 py-2 text-ui-xs text-foreground-subtle/70 border-t border-border/40 flex items-center justify-between">
              <span>HCode Desktop</span>
              <span className="font-mono">v{APP_VERSION}</span>
            </div>
          </nav>

          {/* 右侧设置主面板 */}
          <main key={tab} className="flex-1 min-w-0 overflow-y-auto px-7 py-6">
            {tab === "api" && <ApiChannels />}
            {tab === "general" && <GeneralTab />}
            {tab === "agents" && <AgentsTab />}
            {tab === "hcodeCli" && !isRemote && <GWorkLoopSettings />}
            {tab === "memory" && <MemoryTab />}
            {tab === "notifications" && <NotificationsTab />}
            {tab === "shortcuts" && <ShortcutsTab />}
            {tab === "extensions" && <ExtensionsSection open={open} />}
            {tab === "remote" && <RemoteTab />}
          </main>
        </div>
      </DialogContent>
    </Dialog>
  );
}
