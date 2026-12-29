// Desktop 持有写锁、预设和审批。HCode 通过本机桥接插件观察或投递，绝不另开 headless 替代。
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AgentProvider, AgentEvents, AgentSendParams } from "../types.js";
import type { ChatSteerParams, ChatSteerResult, SessionSummary, AgentStatus } from "../../../shared/types.js";
import { withFileReferences } from "../fileAttachments.js";
import { HarnessStream, type Target } from "./stream.js";
import { AGENTS, HARNESS_OFFLINE as offline } from "../../../shared/agents.js";
import { sendDelegatingPrompt } from "./delegation.js";
import { HarnessBridge } from "./bridge.js";
const index = z.array(
  z.object({ id: z.string(), title: z.string(), updatedAt: z.number(), projectPath: z.string(), running: z.boolean() }),
);
const receipt = z.object({ accepted: z.literal(true) });
function checkPermissionMode(mode: string) {
  if (!AGENTS.dsh.permissionModes.some((option) => option.mode === mode)) throw Error("不支持的 Harness 权限");
}

function content(params: ChatSteerParams) {
  const text = withFileReferences(params.text, params.files ?? []);
  return [
    ...(text ? [{ type: "text", text }] : []),
    ...(params.images ?? []).map((image) => ({ type: "image", data: image.data, name: image.name, mediaType: image.mimeType })),
  ];
}

export class HarnessAgent implements AgentProvider {
  readonly kind = "dsh";
  private sessions = new Map<string, HarnessStream>();
  constructor(
    private events: AgentEvents,
    private bridge = new HarnessBridge(),
  ) {}

  private ping() {
    return this.bridge.request({ op: "ping" }, z.object({ version: z.literal(1), pid: z.number(), delegation: z.boolean().optional() }));
  }
  async getStatus(): Promise<AgentStatus> {
    try {
      const result = await this.ping();
      return { kind: this.kind, found: true, path: "PID " + result.pid, harnessDelegation: result.delegation };
    } catch (error) {
      return { kind: this.kind, found: false, error: (error as Error).message };
    }
  }
  async listModels() {
    const list = await this.bridge.request(
      { op: "models" },
      z.array(z.object({ value: z.string(), label: z.string(), efforts: z.array(z.string()).optional() })),
    );
    return [{ value: "", label: "沿用 Harness 会话模型" }, ...list];
  }
  async listSessions(): Promise<SessionSummary[]> {
    try {
      const list = await this.bridge.request({ op: "list" }, index);
      return list.map((item) => ({ agent: this.kind, ...item, createdAt: item.updatedAt }));
    } catch (error) {
      // 未安装的可选后端没有索引；已经连接时的协议/权限错误必须上报。
      if ((error as Error).message === offline) return [];
      throw error;
    }
  }
  async loadSession(sessionId: string, projectPath: string) {
    return new HarnessStream({ sessionId, projectPath }, "", this.events).open(this.bridge, false, () => {});
  }
  async renameSession(sessionId: string, projectPath: string, title: string) {
    await this.bridge.request({ op: "rename", sessionId, projectPath, title }, z.object({ title: z.string() }));
  }
  async deleteSession() {
    throw Error("请在 Harness 原生工作区归档会话");
  }
  async resumeCommand(): Promise<string[]> {
    throw Error("请在 Harness 或 HCode 中继续原会话");
  }

  /** 观察已存在的会话，不新增回合，手机/桌面重开同样走完整快照。 */
  async attach(key: string, target: Target, options: { defaultPermissionMode: string } | { sending: true }) {
    const current = this.sessions.get(key);
    if (current) {
      if (current.target.projectPath !== target.projectPath || current.target.sessionId !== target.sessionId)
        throw Error("Harness 身份不匹配");
      return current;
    }
    const stream = new HarnessStream(target, key, this.events);
    // 观察首帧会回写输入框权限。仅首次观察应用默认值，发送时由 begin 写入本次选择。
    if ("defaultPermissionMode" in options) {
      checkPermissionMode(options.defaultPermissionMode);
      stream.permissionMode = options.defaultPermissionMode;
    }
    this.sessions.set(key, stream);
    const remove = () => {
      if (this.sessions.get(key) === stream) this.sessions.delete(key);
    };
    try {
      await stream.open(this.bridge, true, remove, "sending" in options);
      return stream;
    } catch (error) {
      remove();
      stream.close();
      throw error;
    }
  }

  async send(params: AgentSendParams) {
    if (params.research || (params.hosted && params.onNativeSession)) throw Error("Harness 不支持该执行权限");
    checkPermissionMode(params.permissionMode);
    const { sessionKey, projectPath, resumeSessionId, model, effort } = params;
    // 老版本仍可发送普通消息，但不向其传输工具目录。
    const hosted = params.hosted && (await this.ping()).delegation ? params.hosted : undefined;
    const existing = this.sessions.get(sessionKey);
    const sessionId = resumeSessionId ?? existing?.target.sessionId;
    const target = sessionId
      ? { sessionId }
      : await this.bridge.request({ op: "create", projectPath }, z.object({ sessionId: z.string() }));
    const stream = await this.attach(sessionKey, { sessionId: target.sessionId, projectPath }, { sending: true });
    const requestId = randomUUID();
    let signal: AbortSignal;
    try {
      await params.onNativeSession?.(target.sessionId);
      signal = stream.begin(params, requestId);
    } catch (error) {
      if (!existing) this.closeSession(sessionKey);
      throw error;
    }
    try {
      const prompt = {
        ...stream.target,
        requestId,
        mode: "queue",
        content: content(params),
        model,
        effort,
        highPrivilege: params.permissionMode === "harness-full",
      };
      if (hosted) await sendDelegatingPrompt(this.bridge, prompt, hosted, signal, message => stream.delegationLost(message));
      else await this.bridge.request({ op: "prompt", ...prompt }, receipt);
      return { sessionKey };
    } catch (error) {
      stream.rejected((error as Error).message);
      if (!existing) this.closeSession(sessionKey);
      throw error;
    }
  }
  private require(key: string) {
    const stream = this.sessions.get(key);
    if (!stream) throw Error("Harness 未连接，请重新打开原会话");
    return stream;
  }
  async steer(key: string, params: ChatSteerParams): Promise<ChatSteerResult> {
    if (params.answer) return { delivered: false, reason: "请在 Harness 处理提问" };
    const stream = this.require(key);
    await this.bridge.request(
      {
        op: "prompt",
        ...stream.target,
        requestId: randomUUID(),
        mode: "steer",
        content: content(params),
        highPrivilege: stream.permissionMode === "harness-full",
      },
      receipt,
    );
    stream.steered();
    return { delivered: true };
  }
  async interrupt(key: string) {
    await this.bridge.request({ op: "cancel", ...this.require(key).target }, receipt);
  }
  async stopBackgroundTask(key: string, jobId: string) {
    await this.bridge.request({ op: "kill", ...this.require(key).target, jobId }, z.object({ outcome: z.string() }));
  }
  async setPermissionMode(key: string, mode: string) {
    checkPermissionMode(mode);
    this.require(key).permissionMode = mode;
  }
  async setModel(key: string) {
    this.require(key);
  } // 选模随下一条消息提交。
  hasSession(key: string) {
    return this.sessions.has(key);
  }
  liveRows(key: string) {
    return this.sessions.get(key)?.rows.snapshot();
  }
  closeSession(key: string) {
    this.sessions.get(key)?.close();
    this.sessions.delete(key);
  }
  respondPermission() {
    return false;
  }
  startWatching() {} // 按需订阅会话，不在启动时激活用户的原生工作区。
  dispose() {
    for (const key of this.sessions.keys()) this.closeSession(key);
  }
}
