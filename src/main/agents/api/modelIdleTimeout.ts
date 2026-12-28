// 自定义 API 的空闲计时只覆盖模型请求。每轮独占一个计时器，工具和权限审批有各自的生命周期。
const IDLE_MINUTES = 5;
const IDLE_MS = IDLE_MINUTES * 60_000;

export class ModelIdleTimeout {
  private readonly controller = new AbortController();
  private timer?: NodeJS.Timeout;
  private activeTools = 0;
  private closed = false;

  readonly signal = this.controller.signal;
  readonly message = `模型连续 ${IDLE_MINUTES} 分钟未响应，本次请求已停止`;

  /** 请求发出前开始等待首帧，后续响应直接刷新同一个计时器。 */
  pulse() {
    if (this.closed || this.activeTools || this.signal.aborted) return;
    if (this.timer) this.timer.refresh();
    else this.timer = setTimeout(() => this.controller.abort(), IDLE_MS);
  }

  /** SDK 可能把推理分片暂存到首段正文才交付。在解码前按实际收到的字节刷新，不复制或保存内容。 */
  observe(response: Response): Response {
    if (!response.body) return response;
    const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform: (bytes, controller) => {
        if (bytes.byteLength) this.pulse();
        controller.enqueue(bytes);
      },
    }));
    return new Response(stream, response);
  }

  /** SDK 可以在模型流尚未结束时并行调工具，最后一个工具返回前不能恢复计时。 */
  toolStarted() {
    this.activeTools++;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  toolFinished() {
    this.activeTools--;
    this.pulse();
  }

  /** 终态可能早于取消中的工具回调，禁止迟到的回调重启计时器。 */
  close() {
    this.closed = true;
    clearTimeout(this.timer);
  }
}
