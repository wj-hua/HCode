// 各 CLI 的静态描述：名称、权限模式、内置模型选项。主进程与渲染进程共用。
import type { AgentKind, ModelOption, PermissionMode, QuotaSource } from "./types.js";

export const HARNESS_OFFLINE = "Harness 桥接未连接，请启动已启用 dsh-hcode-bridge 的 Harness";

export interface PermissionModeOption {
  mode: PermissionMode;
  label: string;
  description: string;
  /** 渲染进程据此选图标 */
  icon: "shield" | "edit" | "plan" | "readonly" | "danger";
  dangerous?: boolean;
}

export interface AgentDescriptor {
  kind: AgentKind;
  name: string;
  command: string;
  permissionModes: PermissionModeOption[];
  /** 内置模型选项；各 CLI 还会在运行时拉取完整列表。 */
  models: ModelOption[];
  /** 支持从某条消息分叉 / 回退。 */
  fork?: boolean;
  /** 支持回合进行中插话；实际能否投递仍由主进程按 CLI 能力判定，不能时退回队列。 */
  steer?: boolean;
}

/** Claude Code 的 effort 档位；模型不支持的档位由 CLI 自动降级。 */
const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

export const AGENTS: Record<AgentKind, AgentDescriptor> = {
  dsh: {
    kind:"dsh", name:"DeepSeek Harness", command:"dsh", steer:true,
    permissionModes:[
      {mode:"harness",label:"Harness 工作区",description:"仅允许向工作区或只读会话发送消息",icon:"shield"},
      {mode:"harness-full",label:"允许高权限会话",description:"也允许向已有高权限会话发送消息，不修改 Harness 权限",icon:"danger",dangerous:true}
    ],
    models:[{value:"",label:"沿用 Harness 会话模型"}],
  },
  api: {
    kind:"api",name:"自定义 API",command:"api",
    permissionModes: [
      { mode: "chat", label: "仅对话", description: "仅发送文字和对话历史，不使用本地工具", icon: "readonly" },
      { mode: "read-only", label: "只读", description: "可查找和读取项目文本，结果发送给所选提供商", icon: "readonly" },
      { mode: "workspace-write", label: "工作区写入", description: "可读项目文本，写入和删除逐次审批，不执行命令", icon: "edit" },
      { mode: "full-access", label: "完全放行", description: "不经审批执行本机命令，可访问项目外文件，结果发送给提供商", icon: "danger", dangerous: true },
    ],
    models:[],
  },
  claude: {
    kind: "claude",
    name: "Claude Code",
    command: "claude",
    permissionModes: [
      { mode: "default", label: "逐条审批", description: "修改文件、执行命令前都会询问你", icon: "shield" },
      { mode: "acceptEdits", label: "自动接受编辑", description: "文件修改自动通过，命令仍需审批", icon: "edit" },
      { mode: "plan", label: "计划模式", description: "只读分析并给出计划，批准后才执行", icon: "plan" },
      {
        mode: "bypassPermissions",
        label: "完全放行",
        description: "不再询问任何操作（谨慎使用）",
        icon: "danger",
        dangerous: true,
      },
    ],
    models: [
      { value: "", label: "默认模型", efforts: CLAUDE_EFFORTS, presetEfforts: true },
      { value: "opus", label: "Opus", efforts: CLAUDE_EFFORTS, presetEfforts: true },
      { value: "sonnet", label: "Sonnet", efforts: CLAUDE_EFFORTS, presetEfforts: true },
      { value: "haiku", label: "Haiku" },
    ],
    fork: true,
    steer: true,
  },
  codex: {
    kind: "codex",
    name: "Codex",
    command: "codex",
    permissionModes: [
      {
        mode: "on-request",
        label: "自动（工作区）",
        description: "可读写当前项目并执行命令，越界时才询问",
        icon: "edit",
      },
      { mode: "untrusted", label: "逐条审批", description: "除安全的只读命令外，执行前都会询问你", icon: "shield" },
      { mode: "read-only", label: "只读", description: "只能读取文件，修改和执行都需要审批", icon: "readonly" },
      {
        mode: "full-access",
        label: "完全放行",
        description: "不受沙箱限制，也不再询问（谨慎使用）",
        icon: "danger",
        dangerous: true,
      },
    ],
    models: [{ value: "", label: "默认模型" }],
    fork: true,
    steer: true,
  },
  agy: {
    kind: "agy",
    name: "Antigravity",
    command: "agy",
    // 普通会话通过 agy acp 交互运行；受限研究模式仍走无头 -p
    permissionModes: [
      {
        mode: "default",
        label: "按 agy 设置",
        description: "遵循 agy 的权限规则，需要确认时弹窗询问",
        icon: "shield",
      },
      {
        mode: "accept-edits",
        label: "自动接受编辑",
        description: "文件修改自动通过，其他操作仍按 agy 的权限规则",
        icon: "edit",
      },
      {
        mode: "bypass",
        label: "完全放行",
        description: "不再询问任何操作（谨慎使用）",
        icon: "danger",
        dangerous: true,
      },
    ],
    models: [{ value: "", label: "默认模型" }],
  },
};

export const AGENT_KINDS: AgentKind[] = ["claude", "codex", "agy", "dsh", "api"];

/** 额度面板里的排列顺序。 */
export const QUOTA_SOURCES: QuotaSource[] = ["claude","codex","agy"];

export function quotaSourceName(source: QuotaSource): string {
  return AGENTS[source].name;
}
