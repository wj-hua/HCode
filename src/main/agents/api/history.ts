// 自定义 API 会话归 HCode 管理。每轮开始和结束原子保存，进程退出留下的未结束记录只供查看。
import { join } from "node:path";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { z } from "zod";
import { trashPaths } from "../../util/trash.js";
import { ChatProjector } from "../chatProjector.js";
const turn = z.object({
  at: z.number(),
  end: z.number().optional(),
  prompt: z.string(),
  steps: z.number().int().positive().optional(),
  tools: z
    .array(
      z.object({
        textOffset: z.number().int().nonnegative(),
        id: z.string(),
        name: z.string(),
        path: z.string().optional(),
        at: z.number(),
        end: z.number(),
        failed: z.boolean(),
      }),
    )
    .optional(),
  text: z.string(),
  error: z.string().optional(),
  cancelled: z.boolean().optional(),
  model: z.string(),
  effort: z.string().optional(),
  usage: z
    .object({
      inputTokens: z.number().optional(),
      outputTokens: z.number().optional(),
      contextUsedTokens: z.number().optional(),
      contextWindowTokens: z.number().optional(),
    })
    .optional(),
});
const schema = z.object({
  id: z.uuid(),
  projectPath: z.string(),
  title: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  turns: z.array(turn),
});
export type History = z.infer<typeof schema>;
export function summary({ id, projectPath, title, createdAt, updatedAt }: History) {
  return { agent: "api" as const, id, projectPath, title, createdAt, updatedAt };
}
export function project(history: History) {
  const rows = new ChatProjector();
  for (const entry of history.turns) {
    rows.beginUserTurn(entry.prompt, entry.at);
    // 旧记录没有步骤时不按工具数猜测，一次请求可以并行调用多个工具。
    if (entry.steps || entry.usage?.outputTokens !== undefined) {
      rows.updateProgress({ step: entry.steps, outputTokens: entry.usage?.outputTokens });
    }
    const end = entry.end ?? entry.at;
    let cursor = 0;
    for (const action of entry.tools ?? []) {
      if (action.textOffset < cursor || action.textOffset > entry.text.length) throw Error("API 会话工具记录顺序无效");
      if (action.textOffset > cursor) rows.answer(entry.text.slice(cursor, action.textOffset), action.at);
      cursor = action.textOffset;
      rows.tool(action.id, action.name, action.path ? { path: action.path } : {}, action.at);
      rows.result(
        action.id,
        action.failed ? "执行失败或已拒绝" : "已执行，详细输出仅在实时会话中显示",
        action.failed,
        action.end,
      );
    }
    if (cursor < entry.text.length) rows.answer(entry.text.slice(cursor), end);
    if (entry.cancelled) rows.closeTurn(end, "completedInterrupted");
    else if (!entry.end || entry.error) rows.failTurn(entry.error ?? "上次请求未完成", end);
    else rows.closeTurn(end);
  }
  rows.drain();
  return rows;
}
export class ApiHistory {
  constructor(private dir: string) {}
  private path(id: string) {
    return join(this.dir, z.uuid().parse(id) + ".json");
  }
  async load(id: string, projectPath?: string) {
    const parsed = schema.safeParse(JSON.parse(await readFile(this.path(id), "utf8")));
    if (!parsed.success || parsed.data.id !== id || (projectPath !== undefined && parsed.data.projectPath !== projectPath))
      throw Error("API 会话损坏或项目不匹配");
    return parsed.data;
  }
  async save(history: History) {
    const target = this.path(history.id);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFile(target + ".tmp", JSON.stringify(history), { mode: 0o600 });
    await rename(target + ".tmp", target);
  }
  async list() {
    const files = await readdir(this.dir).catch((error) => {
      if (error.code === "ENOENT") return [] as string[];
      throw error;
    });
    const items = [];
    for (const file of files) if (file.endsWith(".json")) items.push(summary(await this.load(file.slice(0, -5))));
    return items;
  }
  async remove(id: string, projectPath: string) {
    await this.load(id, projectPath);
    await trashPaths([this.path(id)]);
  }
}
