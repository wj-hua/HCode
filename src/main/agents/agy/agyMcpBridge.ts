// 仅监听 loopback 的会话级 MCP，凭临时令牌绑定宿主运行时；不读取全局配置或信任模型路径。
// 研究角色走 begin（只准入只读与宿主签发写入工具）；普通 ACP 会话走 beginHosted（宿主为本回合签发的委派/记忆工具）。
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { RESEARCH_MCP_NAME, researchTools, type HostedRuntime, type HostedTool, type ResearchRuntime } from '../../sessions/researchRuntime.js';
import { isScopedWriteTool } from '../../sessions/scopedFileWriter.js';
const MAX_CALLS_PER_TURN = 128;
const MCP_PROTOCOL_VERSION = "2024-11-05";
const MAX_REQUEST_BYTES = 256 * 1024;
const LOOPBACK_HOST = '127.0.0.1';
const MCP_PATH = '/mcp';
const requestSchema = z.object({ jsonrpc: z.literal('2.0'), id: z.union([z.string(), z.number()]).optional(), method: z.string(), params: z.unknown().optional() });
const callSchema = z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()), _meta: z.record(z.string(), z.unknown()).optional() }).strict();
const ALLOWED_RESEARCH_TOOLS = new Set(['read_file', 'list_files', 'request_context', 'read_baseline_file', 'read_expert_resource']);
const READ_ONLY_TOOLS = new Set(['read_file', 'list_files', 'read_baseline_file', 'read_expert_resource']);
const toolFailure = (error: unknown) => ({ isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] });
const toolText = (value: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
/** 普通会话续等长耗时宿主调用的工具名；agy 暴露为 mcp_hcode_await_tool_result。 */
export const AWAIT_TOOL_RESULT = 'await_tool_result';
/** agy 1.5.25 对 ACP 会话 MCP 单次调用有 3 分钟硬超时（声明顶层或 _meta 的 timeoutSeconds 均无效）；留余量后改为返回续等句柄。 */
export const HOSTED_CALL_BUDGET_MS = 150_000;
const awaitSchema = { handle: z.string().uuid() };
type BridgeScope = { tools: HostedTool[]; budgetMs?: number; pending: Map<string, Promise<unknown>> };

export class AgyMcpBridge {
  private readonly token = randomBytes(32).toString('hex');
  private readonly server = createServer((request, response) => { void this.handle(request, response); });
  private scope?: BridgeScope;
  /** 普通会话在 session/new、session/load 时就会 tools/list；目录先于回合发布，调用仍只在回合作用域内执行。 */
  private published?: Pick<BridgeScope, 'tools' | 'budgetMs'>;
  private readonly calls = new Map<string | number, { input: z.infer<typeof callSchema>; result: Promise<unknown> }>();
  private origin = '';
  /** agy --agent 角色 frontmatter 使用的 mcpServers 条目。 */
  get config() { return { name: RESEARCH_MCP_NAME, serverUrl: this.origin + MCP_PATH, headers: { Authorization: `Bearer ${this.token}` } }; }
  /** ACP session/new、session/load 的 McpServerHttp 条目；headers 为名值数组。 */
  get acpServer() { return { type: 'http', name: RESEARCH_MCP_NAME, url: this.origin + MCP_PATH, headers: [{ name: 'Authorization', value: `Bearer ${this.token}` }] }; }

  async listen() {
    await new Promise<void>((resolve, reject) => { this.server.once('error', reject); this.server.listen(0, LOOPBACK_HOST, () => { this.server.off('error', reject); resolve(); }); });
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('HCode agy MCP 未建立本地端口');
    this.origin = `http://${LOOPBACK_HOST}:${address.port}`;
  }
  /** 仅准入只读工具和宿主签发的文件范围写入闭包；任意同名工具不能取得写权限。 */
  begin(runtime: ResearchRuntime) {
    if (researchTools(runtime).some(tool => !ALLOWED_RESEARCH_TOOLS.has(tool.name) && !isScopedWriteTool(tool))) throw new Error('agy 未开放非宿主授权的写入工具或自主委派');
    this.scope = { tools: researchTools(runtime), pending: new Map() }; this.calls.clear();
  }
  /**
   * 普通会话按回合绑定宿主工具闭包；工具自身负责源回合取消与权限检查，结束后迟到调用一律拒绝。
   * 超过 budgetMs 的调用不中断，先返回 still_running 句柄，由 await_tool_result 续等同一个真实结果。
   */
  beginHosted(runtime: HostedRuntime, budgetMs = HOSTED_CALL_BUDGET_MS) {
    this.publishHosted(runtime, budgetMs);
    this.scope = { tools: runtime.tools ?? [], budgetMs, pending: new Map() }; this.calls.clear();
  }
  /** 只发布工具目录供 agy 加载会话时发现，不开放执行。 */
  publishHosted(runtime: HostedRuntime, budgetMs = HOSTED_CALL_BUDGET_MS) {
    this.published = { tools: runtime.tools ?? [], budgetMs };
  }
  stop() { this.scope = undefined; this.calls.clear(); }
  close() { this.stop(); this.server.close(); this.server.closeAllConnections(); }

  private async handle(request: IncomingMessage, response: ServerResponse) {
    if (request.headers.host !== new URL(this.origin).host || request.headers.authorization !== `Bearer ${this.token}` || request.url !== MCP_PATH || request.headers.origin && request.headers.origin !== this.origin) { response.writeHead(401).end(); return; }
    if (request.method !== 'POST') { response.writeHead(405).end(); return; }
    let id: string | number | undefined;
    try {
      const chunks: Buffer[] = []; let bytes = 0;
      for await (const chunk of request) { bytes += chunk.length; if (bytes > MAX_REQUEST_BYTES) throw new Error('MCP 请求超过大小限制'); chunks.push(chunk); }
      const input = requestSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8'))); id = input.id;
      // agy 1.5.25 还会发送 notifications/roots/list_changed 等通知；通知无需响应体。
      if (input.method.startsWith('notifications/')) { response.writeHead(202).end(); return; }
      if (id === undefined) throw new Error('MCP 请求缺少 id');
      const result = await this.dispatch(input.method, input.params, id);
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    } catch (error) {
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code: -32600, message: error instanceof Error ? error.message : String(error) } }));
    }
  }
  private async dispatch(method: string, params: unknown, id: string | number): Promise<unknown> {
    if (method === 'initialize') return { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: 'hcode', version: '1.0.0' } };
    const catalog = this.scope ?? this.published;
    if (method === 'tools/list' && catalog) return { tools: [...catalog.tools.map((tool) => describeTool(tool, READ_ONLY_TOOLS.has(tool.name) && !isScopedWriteTool(tool))), ...(catalog.budgetMs ? [describeTool(AWAIT_TOOL, true)] : [])] };
    const scope = this.scope;
    if (!scope) throw new Error('本次 agy 宿主工具作用域已结束');
    if (method !== 'tools/call') throw new Error(`未支持的 MCP 方法：${method}`);
    const input = callSchema.parse(params), previous = this.calls.get(id);
    if (previous) return isDeepStrictEqual(previous.input, input) ? previous.result : toolFailure('重复 MCP 请求 id 与参数冲突');
    if (this.calls.size >= MAX_CALLS_PER_TURN) return toolFailure("当前回合 MCP 工具调用超过上限");
    const result = this.call(scope, input);
    this.calls.set(id, { input, result });
    return result;
  }
  private async call(scope: BridgeScope, input: z.infer<typeof callSchema>) {
    if (!scope.budgetMs) return this.execute(scope, input);
    if (input.name !== AWAIT_TOOL_RESULT) return this.withinBudget(scope, scope.budgetMs, this.execute(scope, input), randomUUID());
    const parsed = z.object(awaitSchema).strict().safeParse(input.arguments);
    const pending = parsed.success ? scope.pending.get(parsed.data.handle) : undefined;
    if (!parsed.success || !pending) return toolFailure('续等句柄无效、已取回或所属回合已结束');
    return this.withinBudget(scope, scope.budgetMs, pending, parsed.data.handle);
  }
  private async execute(scope: BridgeScope, input: z.infer<typeof callSchema>) {
    try {
      const tool = scope.tools.find((entry) => entry.name === input.name);
      if (!tool) throw new Error('未授权的 agy 宿主工具');
      const value = await tool.execute(z.object(tool.schema).strict().parse(input.arguments));
      if (this.scope !== scope) throw new Error('agy 宿主工具已取消，迟到结果不回传');
      return toolText(value);
    } catch (error) { return toolFailure(error); }
  }
  /** 在 agy 超时前交回控制：真实结果先到则直接返回并释放句柄，否则保留同一 Promise 供下次续等。 */
  private async withinBudget(scope: BridgeScope, budgetMs: number, result: Promise<unknown>, handle: string) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<typeof STILL_RUNNING>((resolve) => { timer = setTimeout(() => resolve(STILL_RUNNING), budgetMs); });
    const settled = await Promise.race([result, budget]).finally(() => clearTimeout(timer));
    if (settled !== STILL_RUNNING) { scope.pending.delete(handle); return settled; }
    scope.pending.set(handle, result);
    return toolText({ status: 'still_running', handle, next: `调用 ${AWAIT_TOOL_RESULT} 并传入此 handle 继续等待同一调用的真实结果；不要重复发起原调用，也不要把此状态当作完成或失败。` });
  }
}

const STILL_RUNNING = Symbol('still_running');
/** 续等由桥自身处理，不经宿主工具闭包执行。 */
const AWAIT_TOOL = {
  name: AWAIT_TOOL_RESULT,
  description: '继续等待此前返回 status=still_running 的 HCode 工具调用；传入其 handle，返回真实结果，仍未结束时再次返回 still_running。',
  schema: awaitSchema,
};
function describeTool(tool: Pick<HostedTool, 'name' | 'description' | 'schema'>, readOnly: boolean) {
  return { name: tool.name, description: tool.description, inputSchema: z.toJSONSchema(z.object(tool.schema).strict(), { target: 'draft-7' }), annotations: { readOnlyHint: readOnly, destructiveHint: tool.name === 'delete_file', openWorldHint: false }, _meta: { 'antigravity/alwaysLoad': true } };
}
