// 单一原生会话的生命周期。首帧之前仅重放，实时回合按请求 ID 关联，断线不推断成功。
import { z } from "zod";
import type { AgentEvents, AgentSendParams } from "../types.js";
import type { BackgroundTask } from "../../../shared/backgroundTasks.js";
import type { ChatRunState, SessionLoadResult } from "../../../shared/types.js";
import { HarnessBridge } from "./bridge.js";
import { HarnessProjector } from "./projector.js";

const metadata = z.object({
  title: z.string(),
  model: z.object({ provider: z.string(), model: z.string(), reasoningEffort: z.string().optional() }).nullish(),
  permission: z.string().optional(),
  preset: z.string().nullish(),
});
const job = z.object({
  id: z.string(),
  label: z.string().optional(),
  kind: z.string().optional(),
  status: z.string().optional(),
  text: z.string().optional(),
  detail: z.string().optional(),
});
export interface Target {
  sessionId: string;
  projectPath: string;
}
export class HarnessStream {
  readonly rows = new HarnessProjector();
  readonly stop = new AbortController();
  private jobs = new Map<string, BackgroundTask>();
  private active = false;
  private ready = false;
  private waitingToSend = false;
  private nativePermission?: string;
  private effort?: string;
  private pending?: { turn: string; requestId: string; control: AbortController; onSteer?: () => void };
  private state: ChatRunState = "idle";
  private error?: string;
  private model?: string;
  permissionMode = "harness";
  constructor(
    readonly target: Target,
    readonly key: string,
    private events: AgentEvents,
  ) {}

  snapshot(): SessionLoadResult {
    return { summary: null, rows: this.rows.snapshot(), usage: this.rows.usage, model: this.model, effort: this.effort };
  }
  /** 连接时只读取原会话，桌面端已在运行时同步显示当前状态。 */
  open(bridge: HarnessBridge, watch: boolean, disconnected: () => void, sending = false): Promise<SessionLoadResult> {
    this.waitingToSend = sending;
    return new Promise((resolve, reject) => {
      const receive = (frame: Record<string, unknown>) => {
        if (frame.ready) {
          const info = metadata.parse(frame.ready);
          this.model = info.model ? info.model.provider + "/" + info.model.model : undefined;
          this.rows.drain();
          this.active = watch;
          this.ready = true;
          this.nativePermission = [info.preset, info.permission].filter(Boolean).join(" · ");
          this.effort = info.model?.reasoningEffort;
          resolve(this.snapshot());
          if (watch) {
            this.events.rows(this.key, [{ op: "reset", rows: this.rows.snapshot() }]);
            this.state = this.rows.hasOpenTurn ? "running" : "idle";
            if (!sending) this.publish();
          }
          return;
        }
        if (frame.job) this.onJob(job.parse(frame.job));
        else if (typeof frame.delta === "string") this.rows.delta(frame.delta);
        else if (frame.event) this.onEvent(frame.event);
        else if ("phase" in frame || "outputTokens" in frame) this.rows.progress(frame);
        if (!this.active) return;
        const ops = this.rows.drain();
        if (ops.length) this.events.rows(this.key, ops);
      };
      void bridge
        .request({ op: watch ? "watch" : "history", ...this.target }, z.literal(true), receive, this.stop.signal)
        .then(() => {
          if (!this.ready) throw Error("Harness 未返回会话基线");
          if (watch) throw Error("Harness 观察已停止，请重开会话核对结果");
        })
        .catch((error: Error) => {
          reject(error);
          if (!this.stop.signal.aborted && this.active) {
            for (const task of this.jobs.values()) if (task.status === "running") task.status = "interrupted";
            this.waitingToSend = false;
            this.finish("interrupted", error.message);
            disconnected();
          }
        });
    });
  }
  begin(params: AgentSendParams, requestId: string) {
    this.waitingToSend = false;
    if (!this.active || this.stop.signal.aborted) throw Error("Harness 观察已断开");
    if (this.pending || this.state === "running") throw Error("Harness 原会话正在运行");
    this.rows.lastAnswer = "";
    this.pending = { turn: params.executionTurnId!, requestId, control: new AbortController(), onSteer: params.hosted?.onSteer };
    this.permissionMode = params.permissionMode;
    this.model = params.model ?? this.model;
    this.error = undefined;
    this.state = "running";
    this.publish();
    return this.pending.control.signal;
  }
  /** 委派连接与原生观察独立。回传失败不代表原生已停止，不提前释放回合锁。 */
  delegationLost(message: string) {
    this.error = "委派通道已断开，请核对原任务。" + message;
    this.publish();
  }
  steered() {
    this.pending?.onSteer?.();
  }
  rejected(error: string) {
    this.finish("failed", error);
  }
  close() {
    if (this.pending) this.finish("interrupted", "已断开观察，请在 Harness 核对执行结果");
    this.stop.abort();
  }
  private onEvent(event: unknown) {
    this.rows.consume(event);
    if (!this.active) return;
    if (this.rows.hasOpenTurn && this.state !== "running") {
      this.error = undefined;
      this.state = "running";
      this.publish();
    }
    if (!this.rows.outcome || (event as { type: string }).type !== "turn/end") return;
    if (this.pending && this.pending.requestId !== this.rows.requestId) return;
    this.finish(this.rows.outcome, this.rows.outcome === "failed" ? "Harness 回合执行失败" : undefined);
  }
  private finish(outcome: NonNullable<HarnessProjector["outcome"]>, error?: string) {
    const pending = this.pending;
    this.pending = undefined;
    pending?.control.abort();
    this.state = error ? "error" : "idle";
    this.error = error;
    if (pending)
      this.events.turnOutcome?.({
        agent: "dsh",
        sessionKey: this.key,
        executionTurnId: pending.turn,
        nativeSessionId: this.target.sessionId,
        outcome,
        text: this.rows.lastAnswer,
        error,
        usage: this.rows.usage,
      });
    this.publish();
    this.events.indexChanged([this.target.projectPath]);
  }
  private onJob(item: z.infer<typeof job>) {
    const previous = this.jobs.get(item.id);
    const statuses: Record<string, BackgroundTask["status"]> = {
      running: "running",
      stopping: "running",
      completed: "completed",
      failed: "failed",
      killed: "stopped",
      ended: "ended",
      interrupted: "interrupted",
    };
    const status = item.status ? statuses[item.status] : previous?.status;
    const summary = ((previous?.summary ?? "") + (item.text ?? "") + (item.detail ?? "")).slice(-4000);
    this.jobs.set(item.id, {
      id: item.id,
      description: item.label ?? previous?.description ?? "Harness 任务",
      taskType: item.kind ?? previous?.taskType,
      status: status ?? "ended",
      summary,
    });
    if (this.jobs.size > 50) {
      const oldest = [...this.jobs.values()].find((task) => task.status !== "running");
      if (oldest) this.jobs.delete(oldest.id);
    }
    if (this.active) this.publish();
  }
  private publish() {
    // 新建会话到首次发送之间的空闲基线不能触发队列出队和完成通知。
    if (this.waitingToSend) return;
    const tasks = [...this.jobs.values()];
    this.events.state({
      sessionKey: this.key,
      ...this.target,
      agent: "dsh",
      permissionMode: this.permissionMode,
      state: this.state,
      nativePermission: this.nativePermission,
      model: this.model,
      error: this.error,
      usage: this.rows.usage,
      backgroundTaskDetails: tasks,
      backgroundTasks: tasks.filter((task) => task.status === "running").length,
    });
  }
}
