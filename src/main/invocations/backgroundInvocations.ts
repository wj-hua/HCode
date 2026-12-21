// 普通委派的后台结果与可插话等待。回合只持有等待权，子任务仍由原执行服务持锁、落盘和停止。
import { z } from 'zod';
import { AWAIT_AGENT_RESULT, invocationBelongsToSource, type AgentInvocation, type InvocationSource } from '../../shared/agentInvocation.js';
import type { HostedTool } from '../sessions/researchRuntime.js';
import { ORDINARY_TURN_COMPLETED } from '../sessions/sessionExecutionService.js';

const waitSchema = z.object({ id: z.string().uuid() }).strict();
type Receipt = { invocationId: string } | { batchId: string };
export type AcceptInvocation = (receipt: Receipt) => void;
type StartInvocation = (signal: AbortSignal, accept?: AcceptInvocation) => Promise<unknown>;
export type BackgroundJob = { source: InvocationSource; result: Promise<unknown> };

export function invocationResult(call: AgentInvocation) {
  return { invocationId: call.id, agent: call.input.agent, mode: call.input.mode, status: call.status, output: call.output, error: call.error, nativeSessionId: call.nativeSessionId,
    ...(call.writeScope ? { writeScope: call.writeScope } : {}), ...(call.writeFeedback ? { writeFeedback: call.writeFeedback } : {}) };
}

type InvocationResult = ReturnType<typeof invocationResult>;

/** 跨回合回读与即时交付使用相同标准，缺记录、写入受阻和部分失败均不算整批成功。 */
export function batchResult(batchId: string, results: InvocationResult[]) {
  const complete = results.length > 0 && results.every(result => result.writeScope?.taskCount === results.length);
  const succeeded = complete && results.every(result => result.status === 'succeeded' && !result.writeFeedback?.length);
  return { batchId, status: succeeded ? 'succeeded' : 'incomplete', results,
    verification: complete ? '子任务未运行构建或测试；主 AI 需核对未完成事项并执行原授权内的集成验证。' : '无法确认批次记录完整，请核对原分工与每项终态。' };
}

export class BackgroundInvocations {
  private readonly waiters = new Set<() => void>();
  private steerPending = false;

  constructor(
    private readonly turn: AbortSignal,
    private readonly jobs: Map<string, BackgroundJob>,
    private readonly source: () => InvocationSource,
    private readonly records: () => Promise<AgentInvocation[]>,
  ) {}

  /** 准入前失败沿工具错误通道返回。主回合正常结束时，只有已准入任务可以继续。 */
  async start(launch: StartInvocation) {
    const controller = new AbortController();
    const accepted = Promise.withResolvers<Receipt>();
    let admitted = false;
    const endTurn = () => {
      if (!admitted || this.turn.reason !== ORDINARY_TURN_COMPLETED) controller.abort();
    };
    this.turn.addEventListener('abort', endTurn, { once: true });
    const result = launch(controller.signal, receipt => {
      admitted = true;
      accepted.resolve(receipt);
    });
    try {
      const first = await Promise.race([accepted.promise.then(receipt => ({ receipt })), result.then(value => ({ value }))]);
      if ('value' in first) return first.value;
      const { receipt } = first;
      const id = 'invocationId' in receipt ? receipt.invocationId : receipt.batchId;
      this.track(id, result, endTurn);
      const dispatch = 'invocationId' in receipt ? '如需普通并行，请先派发其余独立任务，再逐项等待。' : '';
      return { ...receipt, status: 'running', next: `${dispatch}请用 await_agent_result({id:"${id}"}) 取回真实结果，不要重复派发。` };
    } finally {
      if (!admitted) this.turn.removeEventListener('abort', endTurn);
    }
  }

  /** 回合与任务均结束后释放内存结果，后续查询以持久化记录为准。 */
  private track(id: string, result: Promise<unknown>, endTurn: () => void) {
    this.jobs.set(id, { source: this.source(), result });
    const release = () => {
      this.turn.removeEventListener('abort', endTurn);
      if (this.turn.aborted) this.jobs.delete(id);
      else this.turn.addEventListener('abort', () => this.jobs.delete(id), { once: true });
    };
    void result.then(release, release);
  }

  /** 插话可能早于等待工具到达。保留一次唤醒，避免刚写入 CLI 的消息又被长等待挡住。 */
  wake() {
    this.steerPending = this.waiters.size === 0;
    for (const resume of this.waiters) resume();
  }

  readonly tool: HostedTool = {
    name: AWAIT_AGENT_RESULT, schema: waitSchema.shape,
    description: '传入 call_agent 的 invocationId 或 call_agents 的 batchId 作为 id，等待同一后台任务的结果。收到插话会提前返回 running，此时先处理用户消息，再按需用原 id 续等。',
    execute: async input => {
      if (this.turn.aborted) throw new Error('当前源回合已结束或取消');
      const { id } = waitSchema.parse(input);
      const job = this.jobs.get(id);
      const source = this.source();
      if (!job) return this.savedResult(id);
      if (!invocationBelongsToSource(job, { ...source, sessionId: source.resumeSessionId })) throw new Error('只能读取当前源会话的委派结果');
      const wake = Promise.withResolvers<void>();
      this.waiters.add(wake.resolve);
      if (this.steerPending) { this.steerPending = false; wake.resolve(); }
      try {
        return await Promise.race([job.result, wake.promise.then(() => ({ status: 'running', reason: 'steered', id }))]);
      } finally { this.waiters.delete(wake.resolve); }
    },
  };

  /** 跨回合读回已结束任务。重启后不从残留 running 记录推断成功，也不自动重启。 */
  private async savedResult(id: string) {
    const records = await this.records();
    const call = records.find(record => record.id === id);
    if (call) return invocationResult(call);
    const batch = records.filter(record => record.writeScope?.batchId === id);
    if (!batch.length) throw new Error('当前源会话没有该委派记录');
    return batchResult(id, batch.map(invocationResult));
  }
}
