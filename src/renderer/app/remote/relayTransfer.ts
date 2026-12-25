// GTools 云节点文件选路。只在直连不可达时切换，传输方式不改变许可、附件归属与已写入断点。
import { AUTO_RELAY_LIMIT, checkOffset, DIRECT_BLOCK, DirectDisconnected, packBlock, unpackBlock,
  type DirectFamily, type ExchangeBlock } from "../../../shared/directTransfer.js";
import { openDirect, type DirectSession, type TransferOptions } from "./directChannel";

export class RelayConfirmationRequired extends Error {}
type Route = "direct" | "relay";
type TransferJobOptions = TransferOptions & {
  confirmed: boolean;
  preferRelay: boolean;
  exchange?: ExchangeBlock;
  route: (value: Route, family?: DirectFamily) => void;
  /** 仅用于展示当前块的实时发送进度，不推进已确认断点。 */
  inFlight?: (sent: number, awaitingReceipt: boolean) => void;
};
type Options = TransferJobOptions & { position: () => number };
const PROBE_INTERVAL = 15_000;

/** 只有一次明确确认才允许该大文件启用中继。主机还会按许可内的原始大小独立校验。 */
async function beginRelay(options: Options) {
  const { permit, confirmed, signal } = options;
  if (permit.size > AUTO_RELAY_LIMIT && !confirmed) throw new RelayConfirmationRequired();
  const result = await options.request({ action: "relay", id: permit.id, offset: options.position(), confirmed }, signal) as {
    relayId: string; offset: number; path?: string;
  };
  if (!result || typeof result.relayId !== "string" || !result.relayId) throw new Error("中继许可无效");
  checkOffset(result.offset, permit.size);
  if (!options.upload && result.offset !== options.position()) throw new Error("中继下载断点不一致");
  if (result.path !== undefined && (!options.upload || typeof result.path !== "string" || result.offset !== permit.size)) {
    throw new Error("无效的附件回执");
  }
  options.route("relay");
  options.progress(result.offset);
  return result;
}

async function relayBlock(options: Options, relayId: string, offset: number) {
  const { permit, upload, write, signal, exchange } = options;
  if (!exchange) throw new Error("当前节点不支持分块中继");
  const length = Math.min(DIRECT_BLOCK, permit.size - offset);
  const data = upload ? await packBlock(new Uint8Array(await upload.slice(offset, offset + length).arrayBuffer())) : new Uint8Array();
  signal.throwIfAborted();
  const result = await exchange(
    { id: permit.id, relayId, offset, data },
    signal,
    upload ? (loaded, total) => {
      const ratio = total > 0 ? Math.min(1, Math.max(0, loaded / total)) : 0;
      const blockSent = Math.min(length, Math.round(ratio * length));
      options.inFlight?.(offset + blockSent, total > 0 && loaded >= total);
    } : undefined,
  );
  signal.throwIfAborted();
  if (upload) {
    if (result instanceof Uint8Array || result.offset !== offset + length) throw new Error("中继写入回执不一致");
    if (result.offset === permit.size && !result.path) throw new Error("主机未确认附件就绪");
    if (result.path !== undefined && (typeof result.path !== "string" || result.offset !== permit.size)) throw new Error("无效的附件回执");
    options.progress(result.offset);
    return result.path;
  }
  if (!(result instanceof Uint8Array) || !write) throw new Error("中继下载响应无效");
  await write(offset, await unpackBlock(result, length));
}

/** 探测与中继并行。只有新通道完成握手，且当前块已确认，才允许新通道接管。 */
async function relay(options: Options) {
  const start = await beginRelay(options);
  if (start.path) return start.path;
  const probe = new AbortController();
  const signal = AbortSignal.any([probe.signal, options.signal]);
  let standby: DirectSession | undefined;
  let nextProbe = Date.now() + PROBE_INTERVAL;
  try {
    do {
      options.signal.throwIfAborted();
      if (standby) {
        options.route("direct", standby.family);
        return await standby.run(options.position());
      }
      if (Date.now() >= nextProbe && typeof RTCPeerConnection !== "undefined") {
        nextProbe = Infinity;
        void openDirect({ ...options, signal, offset: options.position() }, start.relayId).then(session => {
          if (signal.aborted) session.close();
          else standby = session;
        }, () => {
          // 建连探测不影响可用的中继。每个中继块仍独立核验登录和项目授权。
          nextProbe = Date.now() + PROBE_INTERVAL;
        });
      }
      const path = await relayBlock(options, start.relayId, options.position());
      if (path) return path;
    } while (options.position() < options.permit.size);
  } finally {
    probe.abort();
    standby?.close();
  }
}

/** 已传输后断线，先按最后确认位置重连一次。中继接管失败时保留断点，不无限重试。 */
export async function transferWithFallback(job: TransferJobOptions) {
  // 断点由传输流程维护，不能依赖 React 是否已刷新或进度回调是否节流。
  let position = job.offset;
  const progress = (offset: number) => {
    position = offset;
    job.progress(offset);
  };
  const write = job.write;
  const options: Options = {
    ...job, progress, position: () => position,
    write: write && (async (offset, bytes) => {
      await write(offset, bytes);
      progress(offset + bytes.length);
    }),
  };
  options.signal.throwIfAborted();
  const canRelay = options.permit.relay === true && !!options.exchange;
  let retry = true;
  while (!options.preferRelay) {
    let session: DirectSession | undefined;
    try {
      session = await openDirect({ ...options, offset: options.position() });
      options.route("direct", session.family);
      return await session.run(options.position());
    } catch (error) {
      options.signal.throwIfAborted();
      if (!(error instanceof DirectDisconnected)) throw error;
      if (!session || !retry) {
        if (!canRelay) throw error;
        break;
      }
      retry = false;
    } finally { session?.close(); }
  }
  if (!canRelay) throw new Error("当前主机不支持分块中继");
  try {
    return await relay(options);
  } catch (error) {
    options.signal.throwIfAborted();
    if (!(error instanceof DirectDisconnected)) throw error;
    // 新直连在接管瞬间失效，回到已获准的中继，继续使用接收方断点。
    return relay(options);
  }
}
