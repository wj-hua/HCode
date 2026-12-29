// 每轮在主进程冻结 API 工具范围。所有本地操作复用项目读写工具，审批只放行当前一次请求。
import { randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { tool, type ToolSet } from "ai";
import { z } from "zod";
import type { PermissionDecision } from "../../../shared/types.js";
import { delegationTools } from "../delegationTools.js";
import { researchTools, type HostedRuntime, type HostedTool } from "../../sessions/researchRuntime.js";
import { ScopedFileWriter } from "../../sessions/scopedFileWriter.js";
import type { AgentEvents } from "../types.js";
import type { ChatProjector } from "../chatProjector.js";
import type { History } from "./history.js";
import { CommandFailure, commandTool } from "./command.js";

interface Context {
  sessionKey: string;
  events: AgentEvents;
  rows: ChatProjector;
  entry: History["turns"][number];
  signal: AbortSignal;
  mode: string;
  root: string;
}

class ApprovalDenied extends Error {}
const blocked =
  /^(?:\.\.?|\.git|node_modules|\.ssh|\.aws|\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|id_rsa|id_ed25519|.*\.(?:pem|key|p12|pfx))$/i;
function allowedPath(path: string) {
  return path.split("/").every((part) => part && !blocked.test(part));
}

/** 对话渠道不能借链接、别名或设备文件读取项目外内容。新文件允许尾部路径尚未创建。 */
async function checkFile(root: string, path: string) {
  if (!allowedPath(path) || (await realpath(root)) !== root) throw Error("路径不可用");
  let current = root;
  for (const segment of path.split("/")) {
    current = join(current, segment);
    const info = await lstat(current).catch((error) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!info) return;
    if (info.isSymbolicLink() || (await realpath(current)) !== current) throw Error("路径不可用");
    if (!info.isDirectory() && (!info.isFile() || info.nlink !== 1 || info.size > 256 * 1024)) throw Error("文件不可用");
  }
}

export class ApiTools {
  private pending?: { id: string; respond: (approved: boolean) => void };
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly context: Context) {}

  /** 发布的 schema 和执行函数绑定，模型不能自行指定一个未授权的命令处理器。 */
  async catalog(hosted?: HostedRuntime): Promise<ToolSet | undefined> {
    const { mode, signal } = this.context;
    if (mode === "chat") return;
    const root = await realpath(this.context.root);
    const definitions = researchTools({ root });
    if (mode === "workspace-write" || mode === "full-access") {
      definitions.push(...new ScopedFileWriter(root, () => signal.throwIfAborted()).tools());
    }
    if (mode === "full-access") definitions.push(commandTool(root, signal));
    const tools: ToolSet = Object.create(null);
    const delegation = delegationTools(hosted);
    for (const definition of [...definitions, ...delegation]) {
      tools[definition.name] = tool({
        description: definition.description,
        inputSchema: z.object(definition.schema).strict(),
        execute: async (input) => {
          // 多个并行工具按到达顺序执行，避免并发审批、读取与删除相互覆盖。
          const result = this.queue.then(() => this.invoke(root, definition, input, delegation.includes(definition)));
          this.queue = result;
          return result;
        },
      });
    }
    return tools;
  }

  respond(id: string, decision: PermissionDecision) {
    if (!this.pending || this.pending.id !== id) return false;
    this.pending.respond(decision.decision === "allow" && !decision.updatedInput);
    return true;
  }

  private flush() {
    const { events, sessionKey, rows } = this.context;
    events.rows(sessionKey, rows.drain());
  }

  /** 将交互绑定到本轮，关闭会话、停止或超时都会撤销待批项目。 */
  private approve(toolUseId: string, toolName: string, input: Record<string, unknown>) {
    const { sessionKey, events, rows, signal } = this.context;
    signal.throwIfAborted();
    const interactionId = randomUUID();
    rows.setToolPendingApproval(toolUseId, toolName, input, interactionId, Date.now());
    this.flush();
    return new Promise<boolean>((resolve) => {
      const cancel = () => respond(false);
      const respond = (approved: boolean) => {
        this.pending = undefined;
        signal.removeEventListener("abort", cancel);
        rows.resolveToolApproval(toolUseId, approved);
        events.permissionResolved({ sessionKey, interactionId });
        this.flush();
        resolve(approved);
      };
      this.pending = { id: interactionId, respond };
      signal.addEventListener("abort", cancel, { once: true });
      events.permission({
        sessionKey,
        interactionId,
        toolUseId,
        toolName,
        input,
        title: (toolName === "delete_file" ? "删除文件 " : "写入文件 ") + input.path,
        canAllowForSession: false,
        defaultToNo: true,
      });
    });
  }

  private async execute(root: string, definition: HostedTool, input: Record<string, unknown>, id: string) {
    const { mode, signal } = this.context;
    if (typeof input.path === "string") await checkFile(root, input.path);
    else if ((await realpath(root)) !== root) throw Error("项目路径已变更");
    const writing = definition.name === "write_file" || definition.name === "delete_file";
    if (writing && mode === "workspace-write") {
      if (!(await this.approve(id, definition.name, input))) throw new ApprovalDenied("用户拒绝本次操作，请勿重试");
      await checkFile(root, String(input.path));
    }
    signal.throwIfAborted();
    const value = await definition.execute(input);
    if (definition.name === "list_files") return (value as string[]).filter(allowedPath);
    return value;
  }

  /** 只把操作名称、路径和结果状态写入历史。文件正文和命令输出仅参与当前轮模型请求。 */
  private async invoke(root: string, definition: HostedTool, input: Record<string, unknown>, delegated: boolean) {
    const { signal, rows, entry } = this.context;
    signal.throwIfAborted();
    const id = randomUUID(),
      at = Date.now(),
      name = definition.name;
    const textOffset = entry.text.length;
    rows.finishPartial();
    rows.tool(id, name, input, at);
    this.flush();
    let failed = false;
    let output: string;
    try {
      const result = delegated ? await definition.execute(input) : await this.execute(root, definition, input, id);
      output = typeof result === "string" ? result : JSON.stringify(result);
    } catch (error) {
      failed = true;
      if (signal.aborted) output = "操作已停止";
      else if (delegated && error instanceof Error) output = error.message;
      else if (error instanceof CommandFailure || error instanceof ApprovalDenied) output = error.message;
      else output = "工具执行失败，请检查项目路径、文件类型或版本。覆盖和删除必须先读取最新文件并使用返回的 hash。";
    }
    const end = Date.now();
    (entry.tools ??= []).push({
      id,
      name,
      at,
      end,
      failed,
      textOffset,
      path: typeof input.path === "string" ? input.path : undefined,
    });
    rows.result(id, output, failed, end);
    this.flush();
    signal.throwIfAborted();
    return failed ? { error: output } : output;
  }
}
