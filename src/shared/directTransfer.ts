// 云直传的有序二进制通道协议。仅文件上传可协商多块窗口，双方仅从接收端已校验并写入的边界续传。
export type DirectFamily = "IPv6" | "IPv4";
export class DirectDisconnected extends Error {}

export const DIRECT_BLOCK = 512 * 1024;
export const AUTO_RELAY_LIMIT = 20 * 1024 ** 2;
export const HASH_SIZE = 32;
export const BLOCK_PATH = "api/direct/block";
export type RelayBlock = { id: string; relayId: string; offset: number; data: Uint8Array<ArrayBuffer> };
export type RelayReceipt = { offset: number; path?: string };
export type ExchangeBlock = (
  block: RelayBlock,
  signal: AbortSignal,
  onUploadProgress?: (loaded: number, total: number) => void,
) => Promise<Uint8Array<ArrayBuffer> | RelayReceipt>;
const FRAME = 16 * 1024;
export const UPLOAD_WINDOW = 4;
const UPLOAD_FRAMES = UPLOAD_WINDOW * (DIRECT_BLOCK / FRAME + 1);
const SLOW_ACK_MS = 1500;
const FAST_ACK_MS = 750;
const READ_TIMEOUT_MS = 25_000;
const STOPPED = new TextEncoder().encode(JSON.stringify({ stopped: true }));
export const DIRECT_LIMIT = 8 * 1024 ** 3;
const STUN_PORT = 3478;
export const DIRECT_STUN_HOST = "stun.cloudflare.com";
export const DIRECT_STUN = "stun:" + DIRECT_STUN_HOST + ":" + STUN_PORT;

/** 校验用户填写的 STUN 地址并补全协议与端口。只接受无凭据的 stun，不接受 TURN，避免绕过中继确认规则。 */
export function parseStun(raw: string): string | undefined {
  const match = /^(?:stun:)?(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(raw.trim());
  const port = Number(match?.[2] ?? STUN_PORT);
  return match && port > 0 && port <= 65535 ? `stun:${match[1]}:${port}` : undefined;
}

/** 留空用默认服务。手工改坏的配置返回空串，即不使用 STUN，不能擅自改连用户没有选择的服务。 */
export function resolveStun(setting = ""): string {
  return setting.trim() ? parseStun(setting) ?? "" : DIRECT_STUN;
}

/** stun 由主机下发，保证两端使用同一服务。旧主机不返回该字段时网页沿用默认值。 */
export type DirectCapability = { nodeId: string; nodeName: string; relay?: true; resources?: true; stun?: string; stunLookup?: true };
export type Permit = { id: string; size: number; name: string; relay?: true };
export type DirectPipe = {
  send(data: Uint8Array): void;
  /** 新版原生桥一次接收摘要和正文，仍按原有帧边界送入数据通道。 */
  sendBlock?(packet: Uint8Array<ArrayBuffer>): Promise<void>;
  singleBlock?: boolean;
  receive(timeout?: number): Promise<Uint8Array>;
};

export function checkOffset(offset: number, size: number) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > size || (offset !== size && offset % DIRECT_BLOCK)) {
    throw new Error("续传位置无效，请重新选择文件");
  }
}

export function sendControl(pipe: DirectPipe, value: object) {
  const frame = new TextEncoder().encode(JSON.stringify(value));
  if (frame.length > FRAME) throw new Error("直传控制帧过大");
  pipe.send(frame);
}

/** 远端只能发送小型控制帧，业务字段由相应阶段继续校验。 */
export async function control(pipe: DirectPipe, timeout?: number): Promise<Record<string, unknown>> {
  const frame = await pipe.receive(timeout);
  if (frame.length > FRAME) throw new Error("直传控制帧过大");
  const data = JSON.parse(new TextDecoder().decode(frame));
  if (!data || typeof data !== "object") throw new Error("无效的直传响应");
  if (data.failed === true) {
    pipe.send(STOPPED);
    throw new Error("对端无法继续传输，请检查原文件、授权和磁盘空间");
  }
  return data;
}

// 失败回执之前可能仍有已排队的二进制块。最多丢弃一个窗口，既不写盘也不按 JSON 解析。
export async function waitForUploadStop(pipe: DirectPipe) {
  const deadline = performance.now() + READ_TIMEOUT_MS;
  for (let skipped = 0; skipped <= UPLOAD_FRAMES; skipped++) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return;
    const frame = await pipe.receive(remaining);
    if (frame.length === STOPPED.length && STOPPED.every((byte, index) => frame[index] === byte)) return;
  }
}

async function digest(bytes: Uint8Array<ArrayBuffer>) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

/** 中继传二进制帧，前 32 字节与直连共用同一份校验规则。 */
export async function packBlock(bytes: Uint8Array<ArrayBuffer>) {
  const packet = new Uint8Array(HASH_SIZE + bytes.length);
  packet.set(await digest(bytes));
  packet.set(bytes, HASH_SIZE);
  return packet;
}

async function verifyBlock(bytes: Uint8Array<ArrayBuffer>, expected: Uint8Array) {
  const actual = await digest(bytes);
  if (!actual.every((value, index) => value === expected[index])) throw new Error("文件分块校验失败");
}

export async function unpackBlock(packet: Uint8Array<ArrayBuffer>, length: number) {
  if (length < 0 || length > DIRECT_BLOCK || packet.length !== length + HASH_SIZE) throw new Error("文件分块长度异常");
  const bytes = packet.subarray(HASH_SIZE);
  await verifyBlock(bytes, packet.subarray(0, HASH_SIZE));
  return bytes;
}

async function sendBlock(pipe: DirectPipe, bytes: Uint8Array<ArrayBuffer>) {
  if (pipe.sendBlock) return pipe.sendBlock(await packBlock(bytes));
  pipe.send(await digest(bytes));
  for (let start = 0; start < bytes.length; start += FRAME) {
    pipe.send(bytes.subarray(start, start + FRAME));
  }
}

/** 从两块起步，回执变慢时减半，恢复后逐块增大。慢速下保留两块以覆盖回执等待。 */
function nextWindow(current: number, elapsed: number) {
  if (elapsed >= SLOW_ACK_MS) return Math.max(2, Math.floor(current / 2));
  if (elapsed <= FAST_ACK_MS) return Math.min(UPLOAD_WINDOW, current + 1);
  return current;
}

/** 只保存未确认块的边界和发送时间。下载、会话资源及旧端使用单块模式。 */
export async function sendBlocks(pipe: DirectPipe, size: number, offset: number,
  read: (offset: number, length: number) => Promise<Uint8Array<ArrayBuffer>>,
  committed: (offset: number) => void, limit = 1) {
  checkOffset(offset, size);
  const pipelined = limit === UPLOAD_WINDOW && !pipe.singleBlock;
  const pending: { end: number; sent: number }[] = [];
  let windowSize = pipelined ? 2 : 1;
  while (offset < size || pending.length) {
    while (offset < size && pending.length < windowSize) {
      const length = Math.min(DIRECT_BLOCK, size - offset);
      const bytes = await read(offset, length);
      if (bytes.length !== length) throw new Error("原文件已变化");
      await sendBlock(pipe, bytes);
      offset += length;
      pending.push({ end: offset, sent: performance.now() });
    }
    const expected = pending.shift()!;
    if ((await control(pipe)).offset !== expected.end) throw new Error("对端确认位置不一致");
    committed(expected.end);
    if (pipelined) windowSize = nextWindow(windowSize, performance.now() - expected.sent);
  }
}

/** 校验不通过或写盘失败时不推进断点，重连会重发整个未确认块。 */
export async function receiveBlocks(pipe: DirectPipe, size: number, offset: number,
  write: (offset: number, data: Uint8Array<ArrayBuffer>) => Promise<void>) {
  checkOffset(offset, size);
  while (offset < size) {
    const expected = await pipe.receive();
    if (expected.length !== HASH_SIZE) throw new Error("无效的文件校验帧");
    const bytes = new Uint8Array(Math.min(DIRECT_BLOCK, size - offset));
    for (let start = 0; start < bytes.length; start += FRAME) {
      const frame = await pipe.receive();
      if (frame.length !== Math.min(FRAME, bytes.length - start)) throw new Error("文件分块长度异常");
      bytes.set(frame, start);
    }
    await verifyBlock(bytes, expected);
    await write(offset, bytes);
    offset += bytes.length;
    sendControl(pipe, { offset });
  }
}

/** 两端共用的单读者收件箱。超时与对端失联唤醒等待者，限制异常对端积压的帧数。 */
export class DirectInbox {
  private readonly capacity: number;

  constructor(upload = false) {
    this.capacity = upload ? UPLOAD_FRAMES + 3 : DIRECT_BLOCK / FRAME + 4;
  }

  private frames: Uint8Array[] = [];
  private reader?: (frame?: Uint8Array) => void;
  private failure?: Error;

  push(data: Uint8Array) {
    if (this.failure) return;
    if (this.reader) this.reader(data);
    else if (this.frames.length < this.capacity) this.frames.push(data);
    else this.fail(new Error("对端超过传输窗口"));
  }

  fail(error: Error = new DirectDisconnected("直连中断，请恢复传输")) {
    this.failure ??= error;
    this.reader?.();
  }

  async receive(timeout = READ_TIMEOUT_MS): Promise<Uint8Array> {
    if (this.failure) throw this.failure;
    const next = this.frames.shift();
    if (next) return next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new DirectDisconnected("直连超时，请检查网络后重试")), timeout);
      this.reader = (frame) => {
        clearTimeout(timer);
        this.reader = undefined;
        if (frame) resolve(frame);
        else reject(this.failure);
      };
    });
  }
}
