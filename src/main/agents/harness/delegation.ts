// 委派回传只走发起 prompt 的本机连接。参数、可用工具、项目和权限均由本轮 HCode 闭包决定。
import { z } from "zod";
import type { HostedRuntime, HostedTool } from "../../sessions/researchRuntime.js";
import { delegationTools } from "../delegationTools.js";
import type { HarnessBridge } from "./bridge.js";

const callSchema = z.object({ id: z.uuid(), name: z.string(), input: z.record(z.string(), z.unknown()) }).strict();

/** Harness 仅支持 JSON Schema 子集。普通委派只有字符串与枚举，长度和 UUID 在执行前由原 schema 校验。 */
function describe(tool: HostedTool) {
  const schema = z.toJSONSchema(z.object(tool.schema).strict());
  const properties = Object.fromEntries(Object.entries(schema.properties ?? {}).map(([name, field]) => {
    if (typeof field !== "object" || field.type !== "string") throw Error("Harness 委派工具参数不兼容");
    return [name, { type: "string", enum: field.enum }];
  }));
  const prefix = tool.name === "hcode_call_agent" ? "仅在用户授权时委派，先查 hcode_list_agent_targets。收到 running 后用 hcode_await_agent_result 等待结果。不要用命令行代替委派。" : "";
  return { name: tool.name, description: prefix + tool.description,
    parameters: { type: "object", properties, required: schema.required ?? [], additionalProperties: false } };
}

async function execute(tools: HostedTool[], call: z.infer<typeof callSchema>) {
  const tool = tools.find(item => item.name === call.name);
  if (!tool) return "未授权的委派工具";
  const args = z.object(tool.schema).strict().safeParse(call.input);
  if (!args.success) return "委派参数无效，请检查目标、模式和任务 ID";
  try {
    return JSON.stringify(await tool.execute(args.data));
  } catch (error) {
    return JSON.stringify({ error: error instanceof Error ? error.message : "委派失败" });
  }
}

/** ready 只确认原生接收，回合终态仍由 watch 判定。异步回传允许先派发多个任务再等待。 */
export async function sendDelegatingPrompt(bridge: HarnessBridge, prompt: object, hosted: HostedRuntime,
  signal: AbortSignal, disconnected: (message: string) => void) {
  const tools = delegationTools(hosted);
  const request = { op: "delegate", ...prompt, tools: tools.map(describe) };
  return new Promise<void>((resolve, reject) => {
    let accepted = false;
    const handled = new Set<string>();
    void bridge.request(request, z.literal(true), (frame, reply) => {
      if (frame.ready) {
        z.object({ accepted: z.literal(true) }).parse(frame.ready);
        accepted = true;
        resolve();
        return;
      }
      const call = callSchema.parse(frame.call);
      if (!accepted || handled.has(call.id) || signal.aborted) throw Error("Harness 委派请求无效");
      handled.add(call.id);
      void execute(tools, call).then(text => {
        if (!signal.aborted) reply({ id: call.id, text });
      });
    }, signal).then(() => {
      if (!accepted) reject(Error("Harness 未确认接收消息"));
    }, (error: Error) => {
      if (!accepted) reject(error);
      else if (!signal.aborted) disconnected(error.message);
    });
  });
}
