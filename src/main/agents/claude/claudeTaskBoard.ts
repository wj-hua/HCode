// Claude Code 任务工具（TaskCreate / TaskUpdate / TaskList）→ 会话级任务清单。
// 新版 Claude Code 不再提供 TodoWrite，改为逐条增改任务；HCode 的待办卡片与底部面板只认 TodoWrite 全量清单，
// 这里按工具调用重建 Claude 侧的任务列表，再由投影器输出成 TodoWrite 快照。
// 历史接口（getSessionMessages）不带结构化 tool_use_result，实时与历史统一解析工具结果文本。
const CLAUDE_TASK_TOOL_NAMES: ReadonlySet<string> = new Set(["TaskCreate", "TaskUpdate", "TaskList", "TaskGet"]);

type TaskStatus = "pending" | "in_progress" | "completed";

interface ClaudeTask {
  subject: string;
  status: TaskStatus;
}

/** TodoWrite 输入里的单条待办，与 Codex / agy 投影的字段一致。 */
export interface ClaudeTodo {
  content: string;
  status: TaskStatus;
}

// Claude Code 2.1.x 的结果文本：`Task #3 created successfully: 标题`、TaskList 每行 `#3 [in_progress] 标题`。
const CREATED_RESULT = /^Task #(\S+) created successfully/;
const LIST_LINE = /^#(\S+) \[(pending|in_progress|completed)\] (.*)$/;

function isTaskStatus(value: unknown): value is TaskStatus {
  return value === "pending" || value === "in_progress" || value === "completed";
}

/** 任务清单跨轮保留（Claude 的任务列表属于整个会话）；Map 插入顺序即任务创建顺序。 */
export class ClaudeTaskBoard {
  private readonly tasks = new Map<string, ClaudeTask>();

  /**
   * 应用一次已成功的任务工具调用；返回清单是否变化。
   * 结果文本无法识别时不猜测任务 ID，后续 TaskList 结果会重新对齐清单。
   */
  apply(toolName: string, input: Record<string, unknown>, resultText: string): boolean {
    switch (toolName) {
      case "TaskCreate":
        return this.create(input, resultText);
      case "TaskUpdate":
        return this.update(input);
      case "TaskList":
        return this.sync(resultText);
      default:
        return false;
    }
  }

  todos(): ClaudeTodo[] {
    return [...this.tasks.values()].map((task) => ({ content: task.subject, status: task.status }));
  }

  private create(input: Record<string, unknown>, resultText: string): boolean {
    const id = CREATED_RESULT.exec(resultText.trim())?.[1];
    if (!id || typeof input.subject !== "string") return false;
    this.tasks.set(id, { subject: input.subject, status: "pending" });
    return true;
  }

  private update(input: Record<string, unknown>): boolean {
    if (typeof input.taskId !== "string") return false;
    const task = this.tasks.get(input.taskId);
    if (!task) return false;
    if (input.status === "deleted") return this.tasks.delete(input.taskId);
    this.tasks.set(input.taskId, {
      subject: typeof input.subject === "string" ? input.subject : task.subject,
      status: isTaskStatus(input.status) ? input.status : task.status,
    });
    return true;
  }

  /** TaskList 是 Claude 侧的权威快照：整体替换，修正历史缺口或子 agent 带来的偏差。 */
  private sync(resultText: string): boolean {
    const lines = resultText.split("\n").map((line) => line.trim()).filter(Boolean);
    const parsed = lines.map((line) => LIST_LINE.exec(line));
    // 只要有一行不认识就放弃对齐，避免格式变化时把清单清空。
    if (parsed.some((match) => !match)) return false;
    this.tasks.clear();
    for (const match of parsed) this.tasks.set(match![1]!, { subject: match![3]!, status: match![2] as TaskStatus });
    return true;
  }
}

export function isClaudeTaskTool(name: string): boolean {
  return CLAUDE_TASK_TOOL_NAMES.has(name);
}
