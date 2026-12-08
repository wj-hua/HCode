// agy 普通 ACP 会话的宿主工具接入：会话级 loopback MCP 承载 HCode 委派/记忆工具，
// 说明经 `_meta.antigravity.systemPrompt.append` 注入系统提示，不改写用户消息、不写全局 MCP 配置。
import { RESEARCH_MCP_NAME, type HostedRuntime } from "../../sessions/researchRuntime.js";
import { AgyMcpBridge, AWAIT_TOOL_RESULT } from "./agyMcpBridge.js";

/** agy 把会话 MCP 工具暴露为 `mcp_<server>_<tool>`（1.5.25 实测）。 */
const AGY_HOSTED_TOOL_PREFIX = `mcp_${RESEARCH_MCP_NAME}_`;
/** agy 单次 MCP 调用有硬超时，长任务需按句柄续等；说明随宿主工具一并注入。 */
const AGY_AWAIT_INSTRUCTIONS = `agy 调用 HCode 工具若返回 status=still_running，说明原调用仍在宿主运行：用 ${AGY_HOSTED_TOOL_PREFIX}${AWAIT_TOOL_RESULT} 传入返回的 handle 继续等待，直到拿到真实 status/output/error；不要重复发起原调用，也不要把 still_running 当作完成或失败。`;

export interface AgyHostedSessionParams {
  mcpServers: unknown[];
  _meta?: { antigravity: { systemPrompt: { append: string } } };
}

export class AgyHostedTools {
  private bridge: AgyMcpBridge | undefined;
  private listening: Promise<void> | undefined;
  private runtime: HostedRuntime | undefined;
  private memorySnapshot: string | undefined;

  /** 每回合由 Provider 传入；无工具时本会话按原生空 MCP 配置运行。 */
  configure(runtime: HostedRuntime | undefined, memorySnapshot: string | undefined) {
    this.runtime = runtime?.tools?.length ? runtime : undefined;
    this.memorySnapshot = memorySnapshot;
  }

  /**
   * MCP 列表与系统提示只能在 session/new、session/load 时声明；工具集或说明变化时由会话重新加载原生会话。
   * 记忆快照不参与签名：内容随保存频繁变化，重载会中断后台任务，模型可用 memory_search 读取最新记忆。
   */
  get signature(): string {
    return JSON.stringify([this.runtime?.tools?.map((tool) => tool.name) ?? [], this.runtime?.instructions ?? "", this.runtime?.memoryInstructions ?? ""]);
  }

  /** 生成 ACP 会话声明；监听失败直接抛出，由会话把本回合标记为失败，不静默降级为无工具会话。 */
  async sessionParams(): Promise<AgyHostedSessionParams> {
    if (!this.runtime) return { mcpServers: [] };
    const bridge = await this.ensureBridge();
    bridge.publishHosted(this.runtime);
    const append = [this.runtime.instructions, this.runtime.memoryInstructions, AGY_AWAIT_INSTRUCTIONS, this.memorySnapshot].filter(Boolean).join("\n");
    return { mcpServers: [bridge.acpServer], ...(append ? { _meta: { antigravity: { systemPrompt: { append } } } } : {}) };
  }

  /** 绑定本回合的工具闭包；agy 自主发起的原生回合不调用此方法，其工具调用会被桥拒绝。 */
  beginTurn() {
    if (this.runtime && this.bridge) this.bridge.beginHosted(this.runtime);
    else this.bridge?.stop();
  }

  stop() {
    this.bridge?.stop();
  }

  close() {
    this.bridge?.close();
    this.bridge = undefined;
    this.listening = undefined;
  }

  /** 仅本回合宿主签发的同名工具可免审批；源会话权限与取消检查仍由工具自身执行。 */
  owns(nativeToolName: string): boolean {
    if (!nativeToolName.startsWith(AGY_HOSTED_TOOL_PREFIX)) return false;
    const name = nativeToolName.slice(AGY_HOSTED_TOOL_PREFIX.length);
    if (!this.runtime) return false;
    return name === AWAIT_TOOL_RESULT || Boolean(this.runtime.tools?.some((tool) => tool.name === name));
  }

  private async ensureBridge(): Promise<AgyMcpBridge> {
    if (!this.bridge) {
      const bridge = new AgyMcpBridge();
      this.bridge = bridge;
      this.listening = bridge.listen().catch((error: unknown) => {
        if (this.bridge === bridge) { this.bridge = undefined; this.listening = undefined; }
        bridge.close();
        throw error;
      });
    }
    const bridge = this.bridge;
    await this.listening;
    return bridge;
  }
}
