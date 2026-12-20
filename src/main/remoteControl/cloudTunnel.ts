// GTools 云中继 WSS 反向隧道与配对状态机。
// 使用 Node 24 / Electron 内置 WebSocket 与 http.request，不引入额外依赖，不改动原有 SSH 隧道。
import { randomUUID } from "node:crypto";
import { request as httpRequest, type ClientRequest } from "node:http";
import { hostname, networkInterfaces } from "node:os";
import type { CloudPairingState, NotificationFeedEvent, TunnelStatus } from "../../shared/remoteControl.js";

export interface CloudTunnelConfig {
  gatewayUrl: string;
  nodeId: string;
  nodeToken: string;
  localPort: number;
  appVersion: string;
}

export interface CloudPairedResult {
  nodeId: string;
  nodeName: string;
  nodeToken: string;
}

const RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000];
const STABLE_MS = 60_000;
const NETWORK_POLL_MS = 2_000;
const NETWORK_SETTLE_MS = 2_000;
const HEARTBEAT_MS = 15_000;
const CONNECT_TIMEOUT_MS = 15_000;
const PAIRING_POLL_MS = 2_000;

export function normalizeGatewayOrigin(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

export function buildTunnelWsUrl(gatewayOrigin: string): string {
  const wsOrigin = gatewayOrigin.startsWith("https://")
    ? `wss://${gatewayOrigin.slice("https://".length)}`
    : `ws://${gatewayOrigin.slice("http://".length)}`;
  return `${wsOrigin}/gw/v1/tunnel`;
}

export function buildPairingQrUrl(code: string, accessToken: string, machineName: string): string {
  const params = new URLSearchParams();
  params.set("code", code);
  if (accessToken) params.set("token", accessToken);
  if (machineName) params.set("name", machineName);
  return `gtools://hcode/pair?${params.toString()}`;
}

function networkFingerprint(): string {
  return Object.entries(networkInterfaces())
    .flatMap(([name, addresses]) =>
      (addresses ?? [])
        .filter((address) => !address.internal)
        .map((address) => `${name}:${address.family}:${address.address}`),
    )
    .sort()
    .join("|");
}

function packBinaryFrame(streamId: number, chunk: Buffer): Buffer {
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(streamId >>> 0, 0);
  return Buffer.concat([header, chunk]);
}

function toNodeBuffer(data: unknown): Buffer | null {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

/**
 * GTools 云中继 WSS 反向隧道：把网关发来的多路复用请求流式代理到本机 127.0.0.1:<localPort>，
 * 并支持经同一条连接主动上报任务通知事件。
 */
export class CloudRelayTunnel {
  private ws: WebSocket | null = null;
  private config: CloudTunnelConfig | null = null;
  private status: TunnelStatus = { state: "off" };
  private retry = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private stableTimer: NodeJS.Timeout | null = null;
  private connectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private networkTimer: NodeJS.Timeout | null = null;
  private recoveryTimer: NodeJS.Timeout | null = null;
  private stopping = false;
  private ready = false;
  private proof?: string;

  /** 本机临时凭据只由已就绪的云隧道注入，反向 SSH 或网页伪造的转发头不能启用直传。 */
  ownsRequest(headers: import("node:http").IncomingHttpHeaders, nodeId?: string) {
    return this.ready && this.status.state === "connected" && this.config?.nodeId === nodeId &&
      !!this.proof && headers["x-hcode-cloud-proof"] === this.proof &&
      headers["x-forwarded-prefix"] === "/n/" + nodeId && headers["x-forwarded-proto"] === "https";
  }
  private readonly activeRequests = new Map<number, ClientRequest>();

  constructor(
    private readonly onStatus: (status: TunnelStatus) => void,
    private readonly onRevoked?: () => void,
  ) {}

  getStatus(): TunnelStatus {
    return this.status;
  }

  start(config: CloudTunnelConfig): void {
    const same =
      this.config &&
      this.config.gatewayUrl === config.gatewayUrl &&
      this.config.nodeId === config.nodeId &&
      this.config.nodeToken === config.nodeToken &&
      this.config.localPort === config.localPort;
    if (same && (this.ws || this.retryTimer)) return;
    this.config = config;
    this.retry = 0;
    this.stopping = false;
    this.clearTimers();
    this.watchNetwork();
    this.closeSocket();
    this.connect();
  }

  stop(): void {
    this.stopping = true;
    this.config = null;
    this.clearTimers();
    if (this.networkTimer) clearInterval(this.networkTimer);
    this.networkTimer = null;
    this.closeSocket();
    this.setStatus({ state: "off" });
  }

  reconnect(): void {
    if (!this.config || this.stopping) return;
    this.clearTimers();
    this.setStatus({ state: "connecting" });
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      this.retry = 0;
      this.closeSocket();
      this.connect();
    }, NETWORK_SETTLE_MS);
  }

  /** 云中继已就绪时直接经控制信道上报通知事件，不阻塞主进程。 */
  sendNotification(event: NotificationFeedEvent): boolean {
    if (!this.ready || !this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.sendJson({ t: "notify", event });
    return true;
  }

  private watchNetwork(): void {
    if (this.networkTimer) return;
    let fingerprint = networkFingerprint();
    let lastTick = Date.now();
    this.networkTimer = setInterval(() => {
      const current = networkFingerprint();
      const now = Date.now();
      if (current !== fingerprint || now - lastTick > NETWORK_POLL_MS * 3) this.reconnect();
      fingerprint = current;
      lastTick = now;
    }, NETWORK_POLL_MS);
    this.networkTimer.unref();
  }

  private connect(): void {
    const config = this.config;
    if (!config || this.stopping || this.ws || this.recoveryTimer) return;
    const origin = normalizeGatewayOrigin(config.gatewayUrl);
    if (!origin) {
      this.setStatus({ state: "error", error: "云中继服务器地址无效" });
      return;
    }

    this.ready = false;
    this.setStatus({ state: "connecting" });
    let ws: WebSocket;
    try {
      ws = new WebSocket(buildTunnelWsUrl(origin));
      ws.binaryType = "arraybuffer";
    } catch (error) {
      this.scheduleRetry(`云中继连接初始化失败：${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    this.ws = ws;

    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.ws === ws && !this.ready) {
        try {
          ws.close();
        } catch {
          // 忽略关闭异常
        }
      }
    }, CONNECT_TIMEOUT_MS);
    this.connectTimer.unref();

    ws.addEventListener("open", () => {
      if (this.ws !== ws) return;
      this.sendJson({
        t: "auth",
        node_id: config.nodeId,
        token: config.nodeToken,
        app_version: config.appVersion,
      });
    });

    ws.addEventListener("message", (event) => {
      if (this.ws !== ws) return;
      if (typeof event.data === "string") {
        this.handleControlMessage(event.data);
      } else {
        const buffer = toNodeBuffer(event.data);
        if (buffer) this.handleBinaryFrame(buffer);
      }
    });

    ws.addEventListener("close", (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.ready = false;
      this.clearConnectionTimers();
      this.abortAllLocalRequests();
      if (this.stopping || !this.config) return;

      if (event.code === 4003) {
        this.setStatus({ state: "error", error: "此电脑已在 GTools 解绑，请重新配对" });
        this.onRevoked?.();
        return;
      }
      if (event.code === 4001) {
        const reason = event.reason === "replaced" ? "已在其他连接接管，正在重连" : "云中继凭据失效，请重新绑定";
        if (event.reason !== "replaced") {
          this.setStatus({ state: "error", error: reason });
          return;
        }
      }
      this.scheduleRetry("云中继连接已断开，正在重连");
    });

    ws.addEventListener("error", () => {
      // 错误细节随后由 close 事件统一处理退避重连
    });
  }

  private handleControlMessage(raw: string): void {
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return;
      message = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const kind = message.t;
    if (kind === "ready") {
      this.proof = randomUUID();
      this.ready = true;
      if (this.connectTimer) clearTimeout(this.connectTimer);
      this.connectTimer = null;
      this.setStatus({ state: "connected" });
      this.startHeartbeat();
      this.stableTimer = setTimeout(() => {
        this.stableTimer = null;
        this.retry = 0;
      }, STABLE_MS);
      this.stableTimer.unref();
      return;
    }
    if (kind === "ping") {
      this.sendJson({ t: "pong", ts: message.ts });
      return;
    }
    if (kind === "pong") return;

    const streamId = typeof message.id === "number" ? message.id : -1;
    if (streamId <= 0) return;

    if (kind === "req_start") {
      this.startLocalRequest(streamId, message);
    } else if (kind === "req_end") {
      const req = this.activeRequests.get(streamId);
      if (req && !req.writableEnded) req.end();
    } else if (kind === "req_abort") {
      const req = this.activeRequests.get(streamId);
      if (req) {
        this.activeRequests.delete(streamId);
        req.destroy();
      }
    }
  }

  private handleBinaryFrame(frame: Buffer): void {
    if (frame.length < 4) return;
    const streamId = frame.readUInt32BE(0);
    const req = this.activeRequests.get(streamId);
    if (!req || req.writableEnded || req.destroyed) return;
    const payload = frame.subarray(4);
    if (payload.length > 0) req.write(payload);
  }

  private startLocalRequest(streamId: number, message: Record<string, unknown>): void {
    const config = this.config;
    if (!config) return;
    const method = typeof message.method === "string" ? message.method : "GET";
    const path = typeof message.path === "string" && message.path.startsWith("/") ? message.path : "/";
    const headers: Record<string, string | string[]> = {};
    if (Array.isArray(message.headers)) {
      for (const pair of message.headers) {
        if (!Array.isArray(pair) || pair.length !== 2) continue;
        const name = String(pair[0]).toLowerCase();
        const value = String(pair[1]);
        const existing = headers[name];
        if (existing === undefined) headers[name] = value;
        else if (Array.isArray(existing)) existing.push(value);
        else headers[name] = [existing, value];
      }
    }

    delete headers["x-hcode-cloud-proof"];
    if (this.ready && this.proof) headers["x-hcode-cloud-proof"] = this.proof;
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: config.localPort,
        method,
        path,
        headers,
      },
      (res) => {
        const resHeaders: [string, string][] = [];
        for (let idx = 0; idx < res.rawHeaders.length; idx += 2) {
          const key = res.rawHeaders[idx];
          const val = res.rawHeaders[idx + 1];
          if (key !== undefined && val !== undefined) resHeaders.push([key, val]);
        }
        this.sendJson({ t: "res_start", id: streamId, status: res.statusCode ?? 502, headers: resHeaders });
        res.on("data", (chunk: Buffer) => {
          this.sendBinary(streamId, chunk);
        });
        res.on("end", () => {
          this.activeRequests.delete(streamId);
          this.sendJson({ t: "res_end", id: streamId });
        });
        res.on("error", (error) => {
          this.activeRequests.delete(streamId);
          this.sendJson({ t: "res_error", id: streamId, message: error.message });
        });
      },
    );

    req.on("error", (error) => {
      if (this.activeRequests.delete(streamId)) {
        this.sendJson({ t: "res_error", id: streamId, message: error.message });
      }
    });

    this.activeRequests.set(streamId, req);
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.sendJson({ t: "ping", ts: Date.now() });
      }
    }, HEARTBEAT_MS);
    this.heartbeatTimer.unref();
  }

  private scheduleRetry(errorMessage: string): void {
    if (this.stopping || !this.config) return;
    this.setStatus({ state: "error", error: errorMessage });
    const delay = RETRY_DELAYS_MS[Math.min(this.retry, RETRY_DELAYS_MS.length - 1)] ?? 10_000;
    this.retry += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
    this.retryTimer.unref();
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      this.ws.send(JSON.stringify(payload));
    } catch {
      // 连接异常关闭由 close 事件处理
    }
  }

  private sendBinary(streamId: number, chunk: Buffer): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || chunk.length === 0) return;
    try {
      this.ws.send(packBinaryFrame(streamId, chunk));
    } catch {
      // 连接异常关闭由 close 事件处理
    }
  }

  private closeSocket(): void {
    const ws = this.ws;
    this.ws = null;
    this.ready = false;
    this.clearConnectionTimers();
    this.abortAllLocalRequests();
    if (ws) {
      try {
        ws.close(1000, "stopped");
      } catch {
        // 忽略关闭异常
      }
    }
  }

  private abortAllLocalRequests(): void {
    for (const req of this.activeRequests.values()) {
      req.destroy();
    }
    this.activeRequests.clear();
  }

  private clearConnectionTimers(): void {
    if (this.connectTimer) clearTimeout(this.connectTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.stableTimer) clearTimeout(this.stableTimer);
    this.connectTimer = null;
    this.heartbeatTimer = null;
    this.stableTimer = null;
  }

  private clearTimers(): void {
    this.clearConnectionTimers();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.retryTimer = null;
    this.recoveryTimer = null;
  }

  private setStatus(status: TunnelStatus): void {
    if (this.status.state === status.state && this.status.error === status.error) return;
    this.status = status;
    this.onStatus(status);
  }
}

/** 云中继一次性配对状态机：申请 6 位配对码并轮询手机认领结果。 */
export class CloudPairingManager {
  private state: CloudPairingState = { status: "idle" };
  private pollTimer: NodeJS.Timeout | null = null;
  private active: { origin: string; pairingId: string; claimSecret: string } | null = null;

  constructor(
    private readonly onState: (state: CloudPairingState) => void,
    private readonly onClaimed: (result: CloudPairedResult) => void,
    private readonly appVersion: string,
  ) {}

  getState(): CloudPairingState {
    return this.state;
  }

  async start(gatewayUrl: string, accessToken: string): Promise<CloudPairingState> {
    this.cancel();
    const origin = normalizeGatewayOrigin(gatewayUrl);
    if (!origin) {
      return this.update({ status: "error", error: "云中继服务器地址无效" });
    }
    const machineName = hostname().replace(/\.local$/i, "") || "My Mac";
    const platform = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";

    let response: Response;
    try {
      response = await fetch(`${origin}/gw/v1/pairings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          machine_name: machineName,
          platform,
          app_version: this.appVersion,
        }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      return this.update({ status: "error", error: "无法连接 GTools 云中继服务器，请检查网络" });
    }

    if (!response.ok) {
      let message = `申请配对码失败（HTTP ${response.status}）`;
      try {
        const body = (await response.json()) as { message?: string };
        if (body.message) message = body.message;
      } catch {
        // 忽略非 JSON 响应
      }
      return this.update({ status: "error", error: message });
    }

    const payload = (await response.json()) as {
      pairing_id?: string;
      code?: string;
      claim_secret?: string;
      expires_at?: number;
    };
    if (!payload.pairing_id || !payload.code || !payload.claim_secret || !payload.expires_at) {
      return this.update({ status: "error", error: "服务器返回了无效的配对信息" });
    }

    this.active = { origin, pairingId: payload.pairing_id, claimSecret: payload.claim_secret };
    const next = this.update({
      status: "pending",
      code: payload.code,
      qrUrl: buildPairingQrUrl(payload.code, accessToken, machineName),
      expiresAt: payload.expires_at * 1000,
    });
    this.schedulePoll();
    return next;
  }

  cancel(): void {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    const current = this.active;
    this.active = null;
    if (current) {
      void fetch(`${current.origin}/gw/v1/pairings/${current.pairingId}`, {
        method: "DELETE",
        headers: { "X-Pairing-Secret": current.claimSecret },
      }).catch(() => {});
    }
    this.update({ status: "idle" });
  }

  dispose(): void {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    this.active = null;
  }

  private schedulePoll(): void {
    if (!this.active) return;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.pollOnce();
    }, PAIRING_POLL_MS);
    this.pollTimer.unref();
  }

  private async pollOnce(): Promise<void> {
    const current = this.active;
    if (!current) return;
    try {
      const response = await fetch(`${current.origin}/gw/v1/pairings/${current.pairingId}`, {
        headers: { "X-Pairing-Secret": current.claimSecret },
        signal: AbortSignal.timeout(10_000),
      });
      if (this.active !== current) return;
      if (response.status === 410 || response.status === 404) {
        this.active = null;
        this.update({ status: "expired", error: "配对码已过期，请重新生成" });
        return;
      }
      if (!response.ok) {
        this.schedulePoll();
        return;
      }
      const data = (await response.json()) as {
        status?: string;
        node_id?: string;
        name?: string;
        node_token?: string;
      };
      if (data.status === "claimed" && data.node_id && data.node_token) {
        this.active = null;
        this.update({ status: "claimed" });
        this.onClaimed({
          nodeId: data.node_id,
          nodeName: data.name || "My Mac",
          nodeToken: data.node_token,
        });
        return;
      }
      this.schedulePoll();
    } catch {
      if (this.active === current) this.schedulePoll();
    }
  }

  private update(state: CloudPairingState): CloudPairingState {
    this.state = state;
    this.onState(state);
    return state;
  }
}
