// 先订阅后翻页，使用同一个截止序号避免首次加载期间漏掉新事件。
// 套接字每帧上限为 32 MiB。给文字和事件字段留出空间，按消息顺序逐张读取，避免并发堆积原图。
const IMAGE_BUDGET = 30 * 1024 * 1024;
const unavailable = { type: "image", unavailable: true };

/** 只使用原生用户消息里已入库的引用。附件缺失时保留其余内容，不转发宿主错误和存储地址。 */
async function userContent(content, sessionId, invoke) {
  const blocks = [];
  let remaining = IMAGE_BUDGET;
  for (const block of content) {
    if (block.type === "text") blocks.push({ type: "text", text: block.text });
    if (block.type !== "image") continue;
    const { attachment } = block;
    if (!attachment || Math.ceil(attachment.bytes / 3) * 4 > remaining) {
      blocks.push(unavailable);
      continue;
    }
    try {
      const stored = await invoke("attachment", { sessionId, attachment });
      if (stored.attachment.attachmentId !== attachment.attachmentId || stored.data.length > remaining) {
        blocks.push(unavailable);
        continue;
      }
      remaining -= stored.data.length;
      blocks.push({ type: "image", name: attachment.name, mediaType: stored.attachment.mediaType, data: stored.data });
    } catch (error) {
      if (!["session/attachment-invalid", "gateway/invocation-unavailable", "gateway/internal"].includes(error?.code)) throw error;
      blocks.push(unavailable);
    }
  }
  return blocks;
}

async function publish(event, emit, sessionId, invoke) {
  const { type, time, data } = event;
  let visible;
  switch (type) {
    case "user/message":
      if (data.source.kind !== "user") return;
      visible = { source: { kind: "user", rpcId: data.source.rpcId }, content: await userContent(data.content, sessionId, invoke) };
      break;
    case "assistant/message":
    case "assistant/attempt":
      visible = {
        message: { content: textBlocks(data.message?.content) },
        usage: data.usage && { inputTokens: data.usage.inputTokens, outputTokens: data.usage.outputTokens },
      };
      break;
    case "tool/result":
      visible = {
        message: { content: textBlocks(data.message.content), toolCallId: data.message.toolCallId, isError: data.message.isError },
      };
      break;
    case "tool/call":
      visible = { name: data.name, callId: data.callId, arguments: data.arguments };
      break;
    case "step/start":
      visible = { step: data.step };
      break;
    case "turn/start":
      visible = {};
      break;
    case "turn/end":
      visible = { reason: { kind: data.reason.kind } };
      break;
    default:
      return;
  }
  await emit({ event: { type, time, data: visible } });
}
function textBlocks(content) {
  return content?.filter((block) => block.type === "text").map((block) => ({ type: "text", text: block.text })) ?? [];
}

/** 仅发送公开正文、阶段和用量。重复推理和工具参数分片不产生额外帧。 */
function assistantProgress(emit) {
  let phase;
  function change(next) {
    if (next !== phase) emit({ phase: next });
    phase = next;
  }
  function chunk(item) {
    switch (item.type) {
      case "reasoning-delta":
        return change("thinking");
      case "tool-call-delta":
        return change("preparingTool");
      case "text-delta":
        if (!item.text) return;
        phase = "responding";
        return emit({ delta: item.text });
      case "usage":
        return emit({ outputTokens: item.usage.outputTokens });
    }
  }
  return {
    live(frame) {
      if (frame.type === "start") change("waiting");
      if (frame.type === "chunk") chunk(frame.chunk);
    },
    // 0.4 的活动请求尚未写入 assistant/message。先恢复压缩的分片，再接收下一帧。
    restore(attempt) {
      for (const item of attempt?.stream ?? []) {
        if (item.type === "chunk") chunk(item.chunk);
        if (item.type === "text-chunks") chunk({ type: "text-delta", text: item.texts.join("") });
        if (item.type === "reasoning-chunks") change("thinking");
        if (item.type === "tool-call-chunks") change("preparingTool");
      }
    },
  };
}

/** 限制每次请求的记录数，读完基线再通知客户端可发送。 */
async function baseline(frame, address, invoke, emit, progress) {
  const pages = [frame.records];
  let page = frame;
  while (page.hasMore) {
    const beforeSeq = page.records[0]?.event.seq;
    if (beforeSeq === undefined) throw Error("invalid cursor");
    page = await invoke("events", { address, throughSeq: frame.cursor, beforeSeq, maxMessages: 100 });
    pages.push(page.records);
  }
  for (const records of pages.reverse()) for (const record of records) await publish(record.event, emit, address.sessionId, invoke);
  progress?.restore(frame.assistantStream?.activeAttempt);
  const values = frame.projections.values;
  emit({
    ready: {
      title: values.title ?? "",
      model: values.modelSelection?.next,
      permission: values.permissions?.currentValue,
      preset: values.agentPreset,
    },
  });
}

/** 不激活只读访问的冷会话；历史查询在基线后即释放。 */
export async function follow({ invoke, stream, sessionId, emit, signal, watch }) {
  const address = { kind: "session", sessionId };
  const timeline = await stream("session", "follow", { address, assistantStream: true, maxMessages: 100 });
  const progress = watch ? assistantProgress(emit) : undefined;
  async function messages() {
    for await (const frame of timeline) {
      if (frame.type === "snapshot") {
        await baseline(frame, address, invoke, emit, progress);
        if (!watch) return true;
      } else if (frame.type === "event") await publish(frame.event, emit, sessionId, invoke);
      else if (frame.type === "assistant-stream") progress?.live(frame.frame);
    }
    if (!signal.aborted) throw Error("session disconnected");
  }
  if (!watch) return messages();
  const jobs = observeJobs(stream, sessionId, emit, signal);
  return Promise.race([messages(), jobs]);
}

/** 原生任务列表也含无主任务，只转发当前会话拥有的条目和实际输出。 */
async function observeJobs(stream, sessionId, emit, signal) {
  const watching = new Set();
  const rows = await stream("job", "list", { sessionId });
  for await (const frame of rows) {
    for (const job of frame.jobs) {
      if (job.owner !== sessionId || watching.has(job.id)) continue;
      watching.add(job.id);
      emit({ job: { id: job.id, label: job.label, kind: job.kind, status: job.status } });
      void output(job.id).catch((error) => {
        if (!signal.aborted) emit({ job: { id: job.id, status: error.code === "job/not-found" ? "ended" : "interrupted" } });
      });
    }
  }
  if (!signal.aborted) throw Error("jobs disconnected");
  async function output(jobId) {
    const frames = await stream("job", "follow", { sessionId, jobId });
    for await (const frame of frames) {
      if (frame.type === "output") emit({ job: { id: jobId, text: frame.chunks.map((chunk) => chunk.text).join("") } });
      if (frame.type === "status") emit({ job: { id: jobId, status: frame.job.status, detail: frame.job.detail } });
    }
  }
}
