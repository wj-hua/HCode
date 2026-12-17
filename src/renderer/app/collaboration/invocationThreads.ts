// 子会话归组、摘要提取与主会话 MCP 工具调用匹配；纯规则层，不依赖 React 或宿主状态。
import {
  CALL_AGENTS_TOOL,
  CALL_AGENT_TOOL,
  type AgentInvocation,
  type InvocationAgent,
} from '@hcode/shared/agentInvocation';
import type { ToolCallRow } from '@zcode/shared/zcode-protocol-v4';

export interface InvocationThread {
  /** 以链首调用 ID 作为稳定标识，同一子会话多次续接时不发生列表跳动。 */
  id: string;
  agent: InvocationAgent;
  mode: AgentInvocation['input']['mode'];
  /** 按时间从旧到新排列的各轮调用（第 1 轮 → 最新一轮）。 */
  turns: AgentInvocation[];
  latest: AgentInvocation;
  active: boolean;
  batchId?: string;
  createdAt: number;
}

export interface ThreadPartition {
  current: InvocationThread[];
  history: InvocationThread[];
  hasActive: boolean;
}

const SUMMARY_MAX_LENGTH = 72;

/** 判断单次调用是否仍处于未结束的活动状态。 */
export function isActiveInvocation(call: Pick<AgentInvocation, 'status'>): boolean {
  return call.status === 'running' || call.status === 'stopping';
}

/** 从并行任务键或提示词首行提取单行可读摘要，避免列表退化成无信息量的“Codex · 执行”。 */
export function summarizeInvocation(call: AgentInvocation): string {
  const firstLine = call.input.prompt
    .split(/\r?\n/u)
    .map(line => line.replace(/^[#>*\-\s`]+/u, '').trim())
    .find(Boolean) ?? '';
  const taskKey = call.writeScope?.taskKey?.trim();
  const raw = taskKey ? (firstLine ? `${taskKey}：${firstLine}` : taskKey) : firstLine || '未提供任务描述';
  if (raw.length <= SUMMARY_MAX_LENGTH) return raw;
  return `${raw.slice(0, SUMMARY_MAX_LENGTH - 1)}…`;
}

/** 格式化紧凑时间戳（同日显示 HH:mm，跨日补月日），用于列表行右侧定位。 */
export function formatInvocationTime(timestamp: number, now = Date.now()): string {
  const date = new Date(timestamp);
  const ref = new Date(now);
  const pad = (value: number) => String(value).padStart(2, '0');
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const sameDay = date.getFullYear() === ref.getFullYear()
    && date.getMonth() === ref.getMonth()
    && date.getDate() === ref.getDate();
  return sameDay ? hm : `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${hm}`;
}

/**
 * 将平铺的子会话调用按续接链归组为线程。
 * 归组依据：显式 continueInvocationId 链路（带环检测），其次同 agent 且共享非空 nativeSessionId。
 * 并行任务（含 writeScope）保持各自独立条目，避免与同批兄弟任务错误合并。
 */
export function groupInvocationThreads(calls: readonly AgentInvocation[]): InvocationThread[] {
  if (!calls.length) return [];

  const chronological = [...calls].sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
  const byId = new Map(chronological.map(call => [call.id, call]));
  const rootOf = new Map<string, string>();
  const nativeRoot = new Map<string, string>();

  const resolveRoot = (call: AgentInvocation): string => {
    const cached = rootOf.get(call.id);
    if (cached) return cached;

    const visited = new Set<string>([call.id]);
    let cursor = call;
    while (cursor.input.continueInvocationId) {
      const parent = byId.get(cursor.input.continueInvocationId);
      if (!parent || visited.has(parent.id)) break;
      visited.add(parent.id);
      cursor = parent;
    }

    let rootId = cursor.id;
    // 无并行写入作用域时，允许通过相同 nativeSessionId 关联已丢失中间节点的历史续接。
    if (!call.writeScope && call.nativeSessionId) {
      const nativeKey = `${call.input.agent}:${call.nativeSessionId}`;
      const existing = nativeRoot.get(nativeKey);
      if (existing) rootId = existing;
      else nativeRoot.set(nativeKey, rootId);
    }

    rootOf.set(call.id, rootId);
    return rootId;
  };

  const buckets = new Map<string, AgentInvocation[]>();
  for (const call of chronological) {
    const rootId = resolveRoot(call);
    const list = buckets.get(rootId);
    if (list) list.push(call);
    else buckets.set(rootId, [call]);
  }

  const threads: InvocationThread[] = [];
  for (const [id, turns] of buckets) {
    const latest = turns[turns.length - 1]!;
    threads.push({
      id,
      agent: latest.input.agent,
      mode: latest.input.mode,
      turns,
      latest,
      active: turns.some(isActiveInvocation),
      batchId: latest.writeScope?.batchId,
      createdAt: latest.createdAt,
    });
  }

  return threads.sort((left, right) => {
    if (left.active !== right.active) return left.active ? -1 : 1;
    return right.createdAt - left.createdAt || right.id.localeCompare(left.id);
  });
}

/**
 * 划分顶部置顶区与可折叠历史区。
 * 有活动调用时置顶全部活动线程及其同批并行任务；全部结束时置顶最新一条（或最新一批并行任务），其余收进历史。
 */
export function partitionThreads(threads: readonly InvocationThread[]): ThreadPartition {
  if (!threads.length) return { current: [], history: [], hasActive: false };
  const active = threads.filter(thread => thread.active);
  const seed = active.length ? active : threads.slice(0, 1);
  const seedIds = new Set(seed.map(thread => thread.id));
  const batchIds = new Set(seed.flatMap(thread => thread.batchId ? [thread.batchId] : []));

  const current: InvocationThread[] = [];
  const history: InvocationThread[] = [];
  for (const thread of threads) {
    if (seedIds.has(thread.id) || Boolean(thread.batchId && batchIds.has(thread.batchId))) {
      current.push(thread);
    } else {
      history.push(thread);
    }
  }
  return { current, history, hasActive: active.length > 0 };
}

/** 识别主会话时间线里属于 HCode 子会话委派的 MCP 工具名。 */
export function isHcodeAgentInvocationTool(toolName: string | undefined): boolean {
  if (!toolName) return false;
  const normalized = toolName.trim().toLowerCase();
  return normalized === CALL_AGENT_TOOL
    || normalized === CALL_AGENTS_TOOL
    || normalized.endsWith(`__${CALL_AGENT_TOOL}`)
    || normalized.endsWith(`__${CALL_AGENTS_TOOL}`)
    || normalized.endsWith(`_${CALL_AGENT_TOOL}`)
    || normalized.endsWith(`_${CALL_AGENTS_TOOL}`);
}

function tryParseJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    // ZCode ToolCallRow.output 的标准结构为 { text: string, display?: ... }
    if (typeof record.text === 'string') {
      const parsed = tryParseJsonObject(record.text);
      if (parsed) return parsed;
    }
    // 兼容 MCP content 数组包装
    if (Array.isArray(record.content)) {
      for (const item of record.content) {
        if (typeof item === 'object' && item !== null && typeof (item as { text?: unknown }).text === 'string') {
          const parsed = tryParseJsonObject((item as { text: string }).text);
          if (parsed) return parsed;
        }
      }
    }
    return record;
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 将主会话里的 call_agent / call_agents 工具调用行匹配到具体的 AgentInvocation。
 * 优先按返回结果里的 invocationId / batchId 精确匹配；进行中尚无输出时按入参字段匹配最新记录。
 */
export function matchToolCallToInvocation(
  row: Pick<ToolCallRow, 'toolName' | 'input' | 'output'> & { inputText?: string },
  calls: readonly AgentInvocation[],
): AgentInvocation | undefined {
  if (!calls.length || !isHcodeAgentInvocationTool(row.toolName)) return undefined;

  const byId = new Map(calls.map(call => [call.id, call]));
  const parsedOutput = tryParseJsonObject(row.output);
  if (parsedOutput) {
    if (typeof parsedOutput.invocationId === 'string') {
      const exact = byId.get(parsedOutput.invocationId);
      if (exact) return exact;
    }
    if (Array.isArray(parsedOutput.results)) {
      for (const item of parsedOutput.results) {
        if (typeof item === 'object' && item !== null && typeof (item as { invocationId?: unknown }).invocationId === 'string') {
          const matched = byId.get((item as { invocationId: string }).invocationId);
          if (matched) return matched;
        }
      }
    }
    if (typeof parsedOutput.batchId === 'string') {
      const batchMatch = calls.find(call => call.writeScope?.batchId === parsedOutput.batchId);
      if (batchMatch) return batchMatch;
    }
  }

  const input = tryParseJsonObject(row.input) ?? tryParseJsonObject(row.inputText);
  if (!input) return undefined;

  const ordered = [...calls].sort((left, right) => {
    const activeDiff = Number(isActiveInvocation(right)) - Number(isActiveInvocation(left));
    return activeDiff !== 0 ? activeDiff : right.createdAt - left.createdAt;
  });

  if (typeof input.prompt === 'string' && typeof input.agent === 'string') {
    const prompt = input.prompt.trim();
    const agent = input.agent;
    const mode = typeof input.mode === 'string' ? input.mode : undefined;
    const continueId = typeof input.continueInvocationId === 'string' ? input.continueInvocationId : undefined;
    const exactInput = ordered.find(call =>
      call.input.agent === agent
      && (!mode || call.input.mode === mode)
      && call.input.prompt.trim() === prompt
      && (!continueId || call.input.continueInvocationId === continueId),
    );
    if (exactInput) return exactInput;
  }

  if (Array.isArray(input.tasks)) {
    for (const rawTask of input.tasks) {
      if (typeof rawTask !== 'object' || rawTask === null) continue;
      const task = rawTask as Record<string, unknown>;
      if (typeof task.taskKey === 'string' && typeof task.prompt === 'string') {
        const matched = ordered.find(call =>
          call.writeScope?.taskKey === task.taskKey
          && call.input.prompt.trim() === task.prompt!.toString().trim(),
        );
        if (matched) return matched;
      }
    }
  }

  return undefined;
}
