// 页面内的直传任务按云登录和草稿身份隔离。原 File 保持只读，下载写入浏览器私有文件，避免整文件驻留内存。
import { DIRECT_LIMIT, type DirectFamily, type ExchangeBlock, type Permit } from "../../../shared/directTransfer.js";
import type { DirectRequest, StunSource } from "./directChannel";
import { RelayConfirmationRequired, transferWithFallback } from "./relayTransfer";
import type { FileInput } from "@hcode/shared/types";

export interface DirectItem {
  id: string;
  name: string;
  size: number;
  /** 已由接收端校验确认的字节数；暂停/续传严格以此断点为准。 */
  transferred: number;
  /** 仅用于 UI 展示当前块内已发出的字节数，不影响续传断点。 */
  displayTransferred?: number;
  /** 当前块已发出、正等待主机校验写盘回执。 */
  awaitingReceipt?: boolean;
  route?: "direct" | "relay";
  family?: DirectFamily;
  bytesPerSecond?: number;
  phase: "confirmRelay" | "connecting" | "transferring" | "paused" | "verifying" | "failed" | "ready";
  error?: string;
}

type TransferJob = {
  item: DirectItem;
  project: string;
  upload?: File;
  path?: string;
  permit?: Permit;
  confirmed?: boolean;
  controller?: AbortController;
  pending?: Promise<void>;
  ready?: FileInput;
  output?: LocalDownload;
};

class LocalDownload {
  private directory?: FileSystemDirectoryHandle;
  private handle?: FileSystemFileHandle;
  private stream?: FileSystemWritableFileStream;
  file?: File;

  constructor(private readonly id: string) {}

  /** 保留已打开的流，暂停只关闭网络。取消时丢弃尚未提交的私有文件。 */
  async open(size: number) {
    if (this.stream) return;
    if (navigator.storage.estimate) {
      const { quota, usage } = await navigator.storage.estimate();
      if (quota !== undefined && usage !== undefined && size > quota - usage) {
        throw new Error("浏览器可用空间不足，请释放空间或退出隐私浏览后重试");
      }
    }
    const root = await navigator.storage.getDirectory();
    this.directory = await root.getDirectoryHandle("hcode-direct", { create: true });
    this.handle = await this.directory.getFileHandle(this.id, { create: true });
    this.stream = await this.handle.createWritable();
  }

  async write(position: number, data: Uint8Array<ArrayBuffer>) {
    if (!this.stream) throw new Error("下载存储不可用");
    await this.stream.write({ type: "write", position, data });
  }

  async finish(name: string, size: number) {
    if (!this.stream || !this.handle) throw new Error("下载存储已失效");
    await this.stream.close();
    this.stream = undefined;
    const file = await this.handle.getFile();
    if (file.size !== size) throw new Error("下载文件不完整");
    this.file = new File([file], name, { type: "application/octet-stream" });
  }

  async discard() {
    try { await this.stream?.abort(); }
    finally { if (this.handle) await this.directory?.removeEntry(this.id); }
  }
}

async function prepare(job: TransferJob, request: DirectRequest, signal: AbortSignal) {
  const file = job.upload;
  if (file && file.size > DIRECT_LIMIT) throw new Error("单个文件最大支持 8 GiB");
  const source = file ? { direction: "upload", size: file.size, name: file.name } : { direction: "download", path: job.path };
  const permit = await request({ action: "prepare", project: job.project, ...source }, signal) as Permit;
  if (typeof permit?.id !== "string" || !permit.id || typeof permit.name !== "string" ||
      !Number.isSafeInteger(permit.size) || permit.size < 0 || permit.size > DIRECT_LIMIT ||
      (file && (permit.size !== file.size || permit.name !== file.name))) throw new Error("文件许可无效");
  return permit;
}

/** 队列独立于组件挂载，只有当前草稿消费已就绪的上传，其他草稿不能取走结果。 */
export class DirectQueue {
  private readonly jobs = new Map<string, TransferJob>();
  private readonly listeners = new Set<() => void>();
  private items: DirectItem[] = [];
  constructor(private readonly request: DirectRequest, private readonly exchange?: ExchangeBlock, private readonly stun?: StunSource) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  snapshot = () => this.items;

  private update(job: TransferJob, patch: Partial<DirectItem>) {
    job.item = { ...job.item, ...patch };
    this.items = [...this.jobs.values()].map(entry => entry.item);
    for (const listener of this.listeners) listener();
  }

  add(project: string, upload?: File, path?: string) {
    const id = crypto.randomUUID();
    const name = upload?.name ?? path?.split("/").at(-1) ?? "文件";
    const item: DirectItem = { id, name, size: upload?.size ?? 0, phase: "connecting", transferred: 0 };
    this.jobs.set(id, { item, project, upload, path });
    this.resume(id);
  }

  pause = (id: string) => {
    const job = this.jobs.get(id);
    if (!job?.controller || job.item.phase === "verifying") return;
    job.controller.abort();
    this.update(job, { phase: "paused", displayTransferred: undefined, awaitingReceipt: false });
  };

  resume = (id: string) => this.start(id, false);

  /** 确认只属于当前已签发许可，同一队列的其他文件仍需各自确认。 */
  confirmRelay = (id: string) => {
    const job = this.jobs.get(id);
    if (!job || job.item.phase !== "confirmRelay" || !job.permit?.relay) return;
    job.confirmed = true;
    this.start(id, true);
  };

  private start(id: string, preferRelay: boolean) {
    const job = this.jobs.get(id);
    if (!job || job.item.phase === "ready" || (job.controller && !job.controller.signal.aborted)) return;
    const controller = new AbortController();
    job.controller = controller;
    this.update(job, {
      phase: "connecting",
      route: preferRelay ? "relay" : undefined,
      family: undefined,
      bytesPerSecond: undefined,
      displayTransferred: undefined,
      awaitingReceipt: false,
      error: undefined,
    });
    job.pending = this.run(job, controller.signal, preferRelay).catch(async error => {
      if (controller.signal.aborted) return;
      if (error instanceof RelayConfirmationRequired) {
        job.controller = undefined;
        this.update(job, {
          phase: "confirmRelay",
          route: undefined,
          family: undefined,
          bytesPerSecond: undefined,
          displayTransferred: undefined,
          awaitingReceipt: false,
        });
        return;
      }
      let message = error instanceof Error ? error.message : "直传失败，请重试";
      // 写入流一旦出错将无法再次使用，清理未提交的副本并重置本地断点。
      if (error instanceof DOMException && job.output && ["QuotaExceededError", "NotAllowedError", "NotFoundError", "InvalidStateError"].includes(error.name)) {
        await job.output.discard().catch(() => console.warn("无法清理未提交的下载"));
        job.output = undefined;
        message = "浏览器无法写入，请检查可用空间和权限后重试";
        this.update(job, { transferred: 0, displayTransferred: undefined, awaitingReceipt: false });
      }
      if (!controller.signal.aborted) {
        this.update(job, { phase: "failed", displayTransferred: undefined, awaitingReceipt: false, error: message });
      }
    }).finally(() => {
      if (job.controller === controller) job.controller = undefined;
    });
  };

  /** 以接收端已确认的字节计算速率。通道变化后重新采样，不计入等待确认和建连耗时。 */
  private meter(job: TransferJob, signal: AbortSignal) {
    let since = performance.now();
    let initial = job.item.transferred;
    return {
      route: (route: "direct" | "relay", family?: DirectFamily) => {
        since = performance.now();
        initial = job.item.transferred;
        if (!signal.aborted) {
          this.update(job, { route, family, bytesPerSecond: undefined, displayTransferred: undefined, awaitingReceipt: false });
        }
      },
      inFlight: (sent: number, awaitingReceipt: boolean) => {
        if (signal.aborted) return;
        const displayTransferred = Math.min(job.item.size, Math.max(job.item.transferred, sent));
        if (displayTransferred === job.item.displayTransferred && awaitingReceipt === Boolean(job.item.awaitingReceipt)) return;
        this.update(job, {
          displayTransferred,
          awaitingReceipt,
          phase: job.item.phase === "connecting" ? "transferring" : job.item.phase,
        });
      },
      progress: (transferred: number) => {
        if (signal.aborted) return;
        const now = performance.now();
        let bytesPerSecond = job.item.bytesPerSecond;
        if (now - since >= 500) {
          bytesPerSecond = Math.max(0, transferred - initial) * 1000 / (now - since);
          since = now;
          initial = transferred;
        }
        this.update(job, {
          transferred,
          displayTransferred: undefined,
          awaitingReceipt: false,
          bytesPerSecond,
          phase: transferred === job.item.size ? "verifying" : "transferring",
        });
      },
    };
  }

  private async run(job: TransferJob, signal: AbortSignal, preferRelay: boolean) {
    await job.pending;
    signal.throwIfAborted();
    const permit = job.permit ??= await prepare(job, this.request, signal);
    signal.throwIfAborted();
    this.update(job, { size: permit.size, name: permit.name });
    if (!job.upload) {
      job.output ??= new LocalDownload(job.item.id);
      await job.output.open(permit.size);
    }
    const meter = this.meter(job, signal);
    const path = await transferWithFallback({
      request: this.request, stun: this.stun, signal, permit, offset: job.item.transferred, upload: job.upload, ...meter,
      exchange: this.exchange, confirmed: job.confirmed === true, preferRelay,
      write: job.output?.write.bind(job.output),
    });
    signal.throwIfAborted();
    if (job.upload && path) {
      job.ready = { name: permit.name, path, size: permit.size, mimeType: job.upload.type || "application/octet-stream" };
    } else await job.output!.finish(permit.name, permit.size);
    if (!signal.aborted) this.update(job, { phase: "ready", displayTransferred: undefined, awaitingReceipt: false });
  }

  /** 用户手势内优先调出系统共享面板，桌面浏览器使用本地对象 URL。 */
  async save(id: string) {
    const file = this.jobs.get(id)?.output?.file;
    if (!file) return;
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file] });
      return;
    }
    const anchor = document.createElement("a");
    anchor.download = file.name;
    anchor.href = URL.createObjectURL(file);
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(anchor.href), 60_000);
  }

  take(id: string) {
    const ready = this.jobs.get(id)?.ready;
    if (ready) this.cancel(id);
    return ready;
  }

  cancel = (id: string) => {
    const job = this.jobs.get(id);
    if (!job) return;
    job.controller?.abort();
    this.jobs.delete(id);
    this.update(job, {});
    void job.pending?.then(async () => {
      if (job.permit) await this.request({ action: "cancel", id: job.permit.id });
    }).catch(() => console.warn("直传许可未能立即回收，将由主机到期清理"));
    void job.pending?.then(() => job.output?.discard()).catch(() => console.warn("无法清理浏览器直传缓存"));
  };

  clear() { for (const id of this.jobs.keys()) this.cancel(id); }
}
