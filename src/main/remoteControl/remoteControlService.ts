// 远程操控本地服务：只监听回环地址，经反向隧道对外。
// 提供界面静态文件、口令登录、白名单 invoke（POST /api/invoke）与事件推送（SSE /api/events），
// 以及供对接方服务器订阅的通知事件流（SSE /api/notifications/stream，独立订阅令牌）。
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize, sep } from "node:path";
import type { EventChannel, EventMap, InvokeChannel } from "../../shared/ipc.js";
import type { CloudPairingState, NotificationFeedEvent, RemoteControlStatus, RemoteSessionSnapshot } from "../../shared/remoteControl.js";
import type { ChatStateEvent, ChatRowsEvent, ConversationRow, PermissionRequestEvent, RemoteControlSettings, SessionLoadResult, Settings } from "../../shared/types.js";
import { AUTO_RELAY_LIMIT, BLOCK_PATH, DIRECT_BLOCK, HASH_SIZE } from "../../shared/directTransfer.js";
import { REMOTE_MEDIA_PATH } from "../../shared/remoteControl.js";
import type { CloudCredentialStore } from "./cloudCredentialStore.js";
import { SessionResources } from "./sessionResources.js";
import { DirectStunResolver } from "./directStun.js";
import { DirectFiles, directCapability } from "./directFiles.js";
import { CloudPairingManager, CloudRelayTunnel, normalizeGatewayOrigin } from "./cloudTunnel.js";
import { RemoteMedia, RemoteMediaNotFound, REMOTE_IMAGE_HEADERS, type RemoteImage, type RemoteMediaSource } from "./remoteMedia.js";
import { remoteHistoryPage } from "./historyPage.js";
import { RemoteEventClients } from "./eventClients.js";
import { RemoteToolDetails } from "./remoteToolDetails.js";
import { RemoteReferenceNotFound } from "./signedReference.js";
import { previewShell } from "./previewShell.js";
import { HTML_RESOURCE_PATH, RemoteHtmlPreview } from "./remoteHtmlPreview.js";
import { invokeRemoteFile, isRemoteFileChannel } from "./filePreview.js";
import { compress, isCompressible, negotiateEncoding, type ContentEncoding } from "./httpCompression.js";
import { NotificationFeed } from "./notificationFeed.js";
import { checkRemoteInvoke, remoteSettings, REMOTE_EVENTS, type RemotePolicyContext } from "./policy.js";
import { REMOTE_SESSION_TTL_MS, type RemoteSessionStore } from "./sessionStore.js";
import type { RemoteTokenStore } from "./tokenStore.js";
import { ReverseTunnel, validateTunnelConfig } from "./tunnel.js";

const COOKIE = "hcode_remote";
const LOGIN_FAILURE_WINDOW_MS = 60_000;
const MAX_LOGIN_FAILURES = 5;
/** fs:stageAttachment 的 base64 上限为 28 MB，再留出 JSON 外壳。 */
const MAX_INVOKE_BYTES = 30 * 1024 * 1024;
const HEARTBEAT_MS = 15_000;
/** 构建产物目录：文件名带内容哈希，内容变化必然换名，可让浏览器永久缓存。 */
const HASHED_ASSET_DIR = "assets";
const HASHED_ASSET_CACHE = "public, max-age=31536000, immutable";
const STATIC_CACHE = "public, max-age=3600";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

export interface RemoteControlDeps {
  directBinary?: string;
  config(): RemoteControlSettings;
  tokens: RemoteTokenStore;
  /** 通知事件流的订阅令牌；只能读事件摘要，不能登录或调用 invoke。 */
  notificationTokens: RemoteTokenStore;
  /** 登录会话；跨重启保留，关闭开关或重新生成口令时清除。 */
  sessions: RemoteSessionStore;
  policy: RemotePolicyContext;
  /** 调用 handle() 注册的同一个 handler。 */
  invoke(channel: InvokeChannel, args: unknown[]): Promise<unknown>;
  liveRows(sessionKey: string): ConversationRow[] | undefined;
  hasSession(sessionKey: string): boolean;
  /** 从主进程会话元数据读取通知标题，不访问对话正文。 */
  sessionTitle?(state: ChatStateEvent): Promise<string | undefined>;
  /** 渲染进程构建产物目录。 */
  staticDir: string;
  /** ssh 进程的环境变量。 */
  env(): Record<string, string>;
  onStatus(status: RemoteControlStatus): void;
  /** 通知事件的本机监听方；不论远程操控是否开启都会收到。 */
  onNotification?(event: NotificationFeedEvent): void;
  /** 是否为子会话发送完成和出错通知；缺省关闭，等待审批始终通知。 */
  notifySubSessions?(): boolean;
  thumbnail?(image: RemoteImage): RemoteImage;
  /** GTools 云中继可选依赖：不影响现有 SSH 隧道模式和既有单元测试。 */
  cloudCredentials?: CloudCredentialStore;
  appVersion?: string;
  onCloudBound?(binding: { nodeId: string; nodeName: string }): void;
  onCloudUnbound?(): void;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export class RemoteControlService {
  private server: Server | null = null;
  private port = 0;
  private status: RemoteControlStatus = { state: "off", clients: 0, notificationSubscribers: 0, tunnel: { state: "off" } };
  private readonly tunnel: ReverseTunnel;
  private readonly directStun = new DirectStunResolver();
  private directFiles?: DirectFiles;
  private resources?: SessionResources;
  private readonly cloudTunnel: CloudRelayTunnel;
  private readonly cloudPairing: CloudPairingManager;
  private seq = 0;
  private readonly clients = new RemoteEventClients(() => this.updateClients());
  private loginFailures: number[] = [];
  private heartbeat: NodeJS.Timeout | null = null;
  private applying: Promise<void> = Promise.resolve();
  // 中途接入的远程客户端需要的状态；不论开关是否打开都跟踪，开启后立即可用。
  private readonly states = new Map<string, ChatStateEvent>();
  private readonly permissions = new Map<string, PermissionRequestEvent>();
  private readonly feed: NotificationFeed;
  private readonly media: RemoteMedia;
  private readonly tools: RemoteToolDetails;
  private readonly html: RemoteHtmlPreview;
  /** 带哈希构建产物的压缩结果，键为“路径 + 编码”；内容不变，进程内缓存即可。 */
  private readonly compressedAssets = new Map<string, Promise<Buffer>>();

  constructor(private readonly deps: RemoteControlDeps) {
    this.html = new RemoteHtmlPreview(() => deps.policy.projectPaths(), async (source, rowId, path) => {
      if ("sessionKey" in source && this.states.get(source.sessionKey)?.projectPath !== source.projectPath) return false;
      const row = (await this.mediaRows(source)).find(item => item.rowId === rowId);
      if (row?.kind !== "assistantText") return false;
      return [...row.text.matchAll(/\]\((?:<([^>]+)>|([^()\n]+))\)/g)].some(match =>
        (match[1] ?? match[2])?.split(/[?#]/, 1)[0] === path);
    });
    this.media = new RemoteMedia(source => this.mediaRows(source), () => deps.policy.projectPaths());
    this.tools = new RemoteToolDetails(source => this.mediaRows(source));
    this.feed = new NotificationFeed(Date.now, deps.sessionTitle, deps.liveRows, (event) => {
      deps.onNotification?.(event);
      const current = deps.config();
      if (current.enabled && current.mode === "cloud" && (current.cloudNotifications ?? true)) {
        this.cloudTunnel.sendNotification(event);
      }
    }, deps.notifySubSessions);
    this.tunnel = new ReverseTunnel(deps.env, (tunnel) => {
      if (deps.config().mode !== "cloud") this.setStatus({ tunnel });
    });
    this.cloudTunnel = new CloudRelayTunnel(
      (tunnel) => {
        if (tunnel.state === "off") this.stopDirect();
        else if (tunnel.state !== "connected") {
          this.directFiles?.suspend();
          this.resources?.revoke();
        }
        if (deps.config().mode === "cloud") this.setStatus({ tunnel });
      },
      () => {
        this.stopDirect();
        this.deps.cloudCredentials?.clear();
        this.deps.onCloudUnbound?.();
        this.refreshCloudStatus();
      },
    );
    this.cloudPairing = new CloudPairingManager(
      () => this.refreshCloudStatus(),
      (result) => {
        this.deps.cloudCredentials?.save(result.nodeToken);
        this.deps.onCloudBound?.({ nodeId: result.nodeId, nodeName: result.nodeName });
        this.refreshCloudStatus();
        void this.apply();
      },
      deps.appVersion ?? "",
    );
    this.status = { ...this.status, cloud: this.buildCloudStatus() };
  }

  getStatus(): RemoteControlStatus {
    return this.status;
  }

  sessionState(sessionKey: string): ChatStateEvent | undefined {
    return this.states.get(sessionKey);
  }

  /** 按当前设置启动、重启或关闭服务。 */
  apply(): Promise<void> {
    this.applying = this.applying.then(() => this.applyNow()).catch(() => {});
    return this.applying;
  }

  regenerateToken(): string {
    const token = this.deps.tokens.regenerate();
    this.deps.sessions.clear();
    this.stopDirect();
    this.disconnectClients();
    return token;
  }

  regenerateNotificationToken(): string {
    const token = this.deps.notificationTokens.regenerate();
    this.feed.disconnectAll();
    this.updateSubscribers();
    return token;
  }

  /** 由 send() 调用：先更新跟踪状态，再推给在线的远程客户端。 */
  publish<C extends EventChannel>(channel: C, payload: EventMap[C]) {
    if (channel === "chat:state") {
      const event = payload as ChatStateEvent;
      this.states.set(event.sessionKey, event);
    } else if (channel === "permission:requested") {
      const event = payload as PermissionRequestEvent;
      this.permissions.set(event.interactionId, event);
    } else if (channel === "permission:resolved") {
      this.permissions.delete((payload as EventMap["permission:resolved"]).interactionId);
    }
    this.feed.observe(channel, payload);
    if (!this.server || this.clients.size === 0 || !REMOTE_EVENTS.has(channel)) return;
    const outgoing = channel === "chat:rows" ? this.mediaEvent(payload as ChatRowsEvent) : payload;
    this.clients.publish(channel, outgoing as EventMap[C], ++this.seq);
  }

  dispose() {
    this.cloudPairing.dispose();
    this.stop();
  }

  reconnect() {
    if (this.deps.config().mode === "cloud") this.cloudTunnel.reconnect();
    else this.tunnel.reconnect();
  }

  async startCloudPairing(): Promise<CloudPairingState> {
    const config = this.deps.config();
    const accessToken = this.deps.tokens.get();
    return this.cloudPairing.start(config.cloudGatewayUrl ?? "https://hcode.codelink.ltd", accessToken);
  }

  cancelCloudPairing(): void {
    this.cloudPairing.cancel();
  }

  unbindCloud(): void {
    this.cloudPairing.cancel();
    this.cloudTunnel.stop();
    this.deps.cloudCredentials?.clear();
    this.deps.onCloudUnbound?.();
    this.refreshCloudStatus();
    void this.apply();
  }

  private buildCloudStatus() {
    const config = this.deps.config();
    const hasToken = Boolean(this.deps.cloudCredentials?.get());
    const bound = Boolean(config.cloudNodeId && hasToken);
    return {
      bound,
      nodeId: bound ? config.cloudNodeId : undefined,
      nodeName: bound ? config.cloudNodeName || undefined : undefined,
      pairing: this.cloudPairing.getState(),
    };
  }

  private refreshCloudStatus() {
    this.setStatus({ cloud: this.buildCloudStatus() });
  }

  private async applyNow() {
    const config = this.deps.config();
    this.refreshCloudStatus();
    if (!config.enabled) {
      this.stop();
      this.deps.sessions.clear();
      return;
    }
    if (!config.notificationFeed) {
      this.feed.disconnectAll();
      this.updateSubscribers();
    }
    if (!this.server || (config.localPort !== 0 && config.localPort !== this.port)) await this.listen(config);
    if (!this.server) return;

    if (config.mode === "cloud") {
      this.tunnel.stop();
      const nodeToken = this.deps.cloudCredentials?.get();
      if (!config.cloudNodeId || !nodeToken) {
        this.cloudTunnel.stop();
        this.setStatus({ tunnel: { state: "off" } });
        return;
      }
      const origin = normalizeGatewayOrigin(config.cloudGatewayUrl ?? "https://hcode.codelink.ltd");
      if (!origin) {
        this.cloudTunnel.stop();
        this.setStatus({ tunnel: { state: "error", error: "云中继服务器地址无效" } });
        return;
      }
      this.cloudTunnel.start({
        gatewayUrl: origin,
        nodeId: config.cloudNodeId,
        nodeToken,
        localPort: this.port,
        appVersion: this.deps.appVersion ?? "",
      });
      return;
    }

    // 原有 SSH 反向隧道模式保持 100% 原样。
    this.cloudTunnel.stop();
    if (!config.sshHost && !config.remoteBind) {
      this.tunnel.stop();
      return;
    }
    const invalid = validateTunnelConfig(config.sshHost, config.remoteBind);
    if (invalid) {
      this.tunnel.stop();
      this.setStatus({ tunnel: { state: "error", error: invalid } });
      return;
    }
    this.tunnel.start({ sshHost: config.sshHost, remoteBind: config.remoteBind, localPort: this.port });
  }

  private async listen(config: RemoteControlSettings) {
    this.stop();
    this.setStatus({ state: "starting", clients: 0, error: undefined });
    const server = createServer((req, res) => {
      this.handle(req, res).catch((error: unknown) => {
        const status = error instanceof HttpError ? error.status : 500;
        if (!res.headersSent) sendJson(res, status, { ok: false, error: error instanceof Error ? error.message : String(error) });
        else res.destroy();
      });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.localPort, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
    } catch (error) {
      server.close();
      this.setStatus({ state: "error", error: `本地服务启动失败：${error instanceof Error ? error.message : String(error)}` });
      return;
    }
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    this.heartbeat = setInterval(() => {
      this.clients.ping();
      this.feed.ping();
    }, HEARTBEAT_MS);
    this.setStatus({ state: "listening", port: this.port, error: undefined });
  }

  private stop() {
    this.html.clear();
    this.tunnel.stop();
    this.cloudTunnel.stop();
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    this.disconnectClients();
    this.feed.disconnectAll();
    this.updateSubscribers();
    if (this.server) {
      this.server.close();
      this.server.closeAllConnections();
      this.server = null;
      this.port = 0;
    }
    if (this.status.state !== "off") this.setStatus({ state: "off", port: undefined, clients: 0, notificationSubscribers: 0, error: undefined });
  }

  private disconnectClients() {
    this.clients.disconnect();
  }

  private setStatus(patch: Partial<RemoteControlStatus>) {
    this.status = { ...this.status, ...patch };
    this.deps.onStatus(this.status);
  }

  private updateClients() {
    if (this.status.clients !== this.clients.size) this.setStatus({ clients: this.clients.size });
  }

  private updateSubscribers() {
    const count = this.feed.subscriberCount;
    if (this.status.notificationSubscribers !== count) this.setStatus({ notificationSubscribers: count });
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const { pathname } = new URL(req.url ?? "/", "http://localhost");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (!pathname.startsWith("/api/")) return this.serveStatic(req, res, pathname);
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "GET" && pathname === "/api/notifications/stream") return this.openNotificationStream(req, res);
    if (req.method === "POST" && pathname === "/api/login") return this.login(req, res);
    if (req.method === "POST" && pathname === "/api/logout") {
      const sid = sessionCookie(req);
      if (sid) {
        this.deps.sessions.revoke(sid);
        this.directFiles?.revoke(sid);
        this.resources?.revoke(sid);
      }
      res.setHeader("Set-Cookie", `${COOKIE}=; HttpOnly; SameSite=Strict; Path=${cookiePath(req)}; Max-Age=0`);
      return sendJson(res, 200, { ok: true });
    }
    if (pathname.startsWith(`/${HTML_RESOURCE_PATH}`)) {
      if (req.method !== "HEAD" && req.method !== "GET") throw new HttpError(405, "Method not allowed");
      if (req.headers["service-worker"]) throw new HttpError(403, "预览不能注册 Service Worker");
      const resource = pathname.slice(HTML_RESOURCE_PATH.length + 1);
      const primary = sessionCookie(req);
      const session = primary ?? this.html.assetSession(resource);
      if (!session || !this.deps.sessions.isValid(session)) throw new HttpError(401, "预览登录已过期");
      const cloud = primary && req.method === "GET" && this.capability(req);
      const query = new URL(req.url!, "http://localhost").searchParams;
      const shell = cloud && query.has("__hc_frame");
      // 沙箱不携带网关 Cookie。父页面代取时仍须逐项验证租约和已声明的依赖。
      const page = cloud && query.has("__hc_asset")
        ? await this.html.readDirect(resource, session)
        : await this.html.read(resource, shell ? "HEAD" : req.method, session, !primary);
      const result = shell && page.ok ? previewShell(page) : page;
      res.setHeader("X-Frame-Options", "SAMEORIGIN");
      res.writeHead(result.status, Object.fromEntries(result.headers));
      res.end(Buffer.from(await result.arrayBuffer()));
      return;
    }
    if (!this.authorized(req)) throw new HttpError(401, "需要登录");
    if (pathname.startsWith(`/${REMOTE_MEDIA_PATH}`)) return this.serveMedia(req, res, pathname);
    if (req.method === "GET" && pathname === "/api/events") return this.openEvents(req, res);
    const isBlock = pathname === "/" + BLOCK_PATH;
    if (req.method === "POST" && (pathname === "/api/direct" || isBlock) && this.deps.config().mode === "cloud") {
      return this.direct(req, res, isBlock);
    }
    if (req.method === "POST" && pathname === "/api/invoke") return this.invoke(req, res);
    throw new HttpError(404, "Not found");
  }

  /**
   * 只接受未经反向代理的直连请求（对接方服务器经 SSH 隧道直连本地端口），
   * 带 X-Forwarded-* 的请求来自公网代理，一律按不存在处理；订阅令牌与登录口令、Cookie 互不通用。
   */
  private openNotificationStream(req: IncomingMessage, res: ServerResponse) {
    const forwarded = Object.keys(req.headers).some((name) => name.startsWith("x-forwarded-"));
    if (!this.deps.config().notificationFeed || forwarded) throw new HttpError(404, "Not found");
    const match = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
    if (!match || !this.deps.notificationTokens.matches(match[1]!)) throw new HttpError(401, "订阅令牌无效");
    const lastEventId = req.headers["last-event-id"];
    this.feed.attach(res, typeof lastEventId === "string" ? lastEventId : undefined, () => this.updateSubscribers());
  }

  private async login(req: IncomingMessage, res: ServerResponse) {
    requireRemoteHeader(req);
    const now = Date.now();
    this.loginFailures = this.loginFailures.filter((at) => now - at < LOGIN_FAILURE_WINDOW_MS);
    if (this.loginFailures.length >= MAX_LOGIN_FAILURES) throw new HttpError(429, "尝试次数过多，请稍后再试");
    const body = await readJson(req, 4096) as { token?: unknown };
    if (typeof body.token !== "string" || !this.deps.tokens.matches(body.token)) {
      this.loginFailures.push(now);
      throw new HttpError(401, "口令错误");
    }
    const sid = this.deps.sessions.create(now);
    const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
    res.setHeader("Set-Cookie", `${COOKIE}=${sid}; HttpOnly; SameSite=Strict; Path=${cookiePath(req)}; Max-Age=${REMOTE_SESSION_TTL_MS / 1000}${secure}`);
    sendJson(res, 200, { ok: true });
  }

  private authorized(req: IncomingMessage): boolean {
    const sid = sessionCookie(req);
    return sid !== undefined && this.deps.sessions.isValid(sid);
  }

  private openEvents(req: IncomingMessage, res: ServerResponse) {
    this.clients.open(req, res, { seq: this.seq, permissions: [...this.permissions.values()] });
  }

  private stopDirect() {
    this.directFiles?.close();
    this.directFiles = undefined;
    this.resources?.close();
    this.resources = undefined;
  }

  private capability(req: IncomingMessage) {
    const config = this.deps.config();
    if (config.mode !== "cloud") return;
    return directCapability(config, this.cloudTunnel.ownsRequest(req.headers, config.cloudNodeId), this.deps.directBinary);
  }

  /** 云网关先验证节点归属，本机再检查云隧道来源、登录和单文件授权。 */
  private async direct(req: IncomingMessage, res: ServerResponse, isBlock: boolean) {
    requireRemoteHeader(req);
    const capability = this.capability(req);
    if (!capability || !this.deps.directBinary) throw new HttpError(404, "Not found");
    const body = isBlock ? await readBody(req, DIRECT_BLOCK + HASH_SIZE) : await readJson(req, 64 * 1024) as Record<string, unknown>;
    const sid = sessionCookie(req)!;
    if (!this.capability(req) || !this.deps.sessions.isValid(sid)) throw new HttpError(401, "请重新登录");
    const valid = (owner: { nodeId: string; sid: string }) => {
      const config = this.deps.config();
      return config.enabled && config.mode === "cloud" && config.cloudNodeId === owner.nodeId &&
        this.deps.sessions.isValid(owner.sid);
    };
    try {
      // 地址准备独立于聊天登录。客户端不得指定查询域名或覆盖主机自定义设置。
      if (!Buffer.isBuffer(body) && body.action === "stun") {
        const result = capability.stunLookup ? await this.directStun.resolve() : { stun: capability.stun };
        return sendJson(res, 200, { ok: true, result });
      }
      const stun = capability.stunLookup ? this.directStun.current().stun : capability.stun;
      const owner = { nodeId: capability.nodeId, sid };
      if (!Buffer.isBuffer(body) && (body.action === "resources" || body.action === "renewResources")) {
        this.resources ??= new SessionResources({
          dispatch: (channel, args, session) => this.dispatch(channel, args, session),
          resource: (command, session) => this.readSessionAsset(command, session),
        }, valid);
        const result = await this.resources.request(owner, body, this.deps.directBinary, stun);
        return sendJson(res, 200, { ok: true, result });
      }
      this.directFiles ??= new DirectFiles(this.deps.policy, valid);
      if (Buffer.isBuffer(body)) {
        const offset = req.headers["x-hcode-offset"];
        if (typeof offset !== "string" || !/^\d+$/.test(offset)) throw new Error("无效的文件偏移量");
        const block = await this.directFiles.block(owner, {
          id: req.headers["x-hcode-file"], relayId: req.headers["x-hcode-relay"], offset: Number(offset), data: body,
        });
        if (!(block instanceof Uint8Array)) return sendJson(res, 200, { ok: true, result: block });
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": block.length, "Cache-Control": "no-store" });
        res.end(block);
        return;
      }
      const result = await this.directFiles.request(owner, body, this.deps.directBinary, stun);
      sendJson(res, 200, { ok: true, result });
    } catch (error) {
      const message = error instanceof Error && !("code" in error) ? error.message : "无法访问文件，请检查存储和权限";
      sendJson(res, 400, { ok: false, error: message });
    }
  }

  private async invoke(req: IncomingMessage, res: ServerResponse) {
    requireRemoteHeader(req);
    const body = await readJson(req, MAX_INVOKE_BYTES) as { channel?: unknown; args?: unknown; imageRef?: unknown };
    const channel = typeof body.channel === "string" ? body.channel : "";
    const args = Array.isArray(body.args) ? body.args : [];
    try {
      const sid = sessionCookie(req)!;
      if (body.imageRef !== undefined) {
        const capability = this.capability(req);
        if (!capability || !this.resources || !args[0] || typeof args[0] !== "object") throw new HttpError(403, "图片引用不可用");
        const images = this.resources.images.take({ nodeId: capability.nodeId, sid }, body.imageRef, channel, args[0]);
        args[0] = { ...args[0], images };
      }
      const result = await this.dispatch(channel, args, sid);
      const directFiles = channel === "chat:live" ? this.capability(req) : undefined;
      await sendCompressedJson(req, res, { ok: true, result, directFiles });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      sendJson(res, 200, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async dispatch(channel: string, args: unknown[], session: string): Promise<unknown> {
    if (channel === "fs:createHtmlPreview") return this.html.create(args, session);
    if (channel === "fs:releaseHtmlPreview") return this.html.release(args[0], session);
    if (channel === "preview:imageUrl") return this.media.fileUrl(args[0]);
    if (isRemoteFileChannel(channel)) return invokeRemoteFile(channel, args, this.deps.policy.projectPaths());
    if (channel === "tools:detail") return this.tools.read(args[0] as string);
    if (channel === "sessions:refresh") {
      if (!checkRemoteInvoke(this.deps.policy, "sessions:load", [args[0]])) throw new HttpError(403, "远程不能读取该会话");
      const ref = args[0] as import("../../shared/types.js").SessionRef;
      const history = await this.deps.invoke("sessions:load", [ref]) as SessionLoadResult;
      const first = args[1];
      if (first !== undefined && (!Number.isSafeInteger(first) || (first as number) <= 0)) throw new HttpError(400, "无效的会话刷新位置");
      const page = remoteHistoryPage(history, ref);
      const start = first === undefined ? -1 : history.rows.findIndex(row => row.rowId >= (first as number));
      if (start >= 0) { page.rows = history.rows.slice(start); page.earlierRows = start > 0 ? { ref, beforeRowId: page.rows[0]!.rowId } : undefined; }
      return { ...page, rows: this.remoteRows(page.rows, { ref }) };
    }
    if (channel === "sessions:page") {
      if (!checkRemoteInvoke(this.deps.policy, "sessions:load", [args[0]])) throw new HttpError(403, "远程不能读取该会话");
      const ref = args[0] as import("../../shared/types.js").SessionRef;
      const result = await this.deps.invoke("sessions:load", [ref]) as SessionLoadResult;
      const page = remoteHistoryPage(result, ref, args[1] == null ? undefined : args[1] as number);
      return { ...page, rows: this.remoteRows(page.rows, { ref }) };
    }
    if (channel === "chat:live") {
      return [...this.states.values()].filter((event) => this.deps.hasSession(event.sessionKey));
    }
    if (channel === "chat:snapshot") return this.snapshot(String(args[0] ?? ""));
    if (!checkRemoteInvoke(this.deps.policy, channel, args)) throw new HttpError(403, `远程不能调用：${channel}`);
    const result = await this.deps.invoke(channel, args);
    if (channel === "harness:observe") {
      const ref = args[0] as import("../../shared/types.js").SessionRef;
      const history = result as SessionLoadResult;
      const page = args[2] === true ? history : remoteHistoryPage(history, ref);
      return { ...page, rows: this.remoteRows(page.rows, { ref }) };
    }
    if (channel === "sessions:load") {
      const history = result as SessionLoadResult;
      return { ...history, rows: this.media.mapRows(history.rows, { ref: args[0] as import("../../shared/types.js").SessionRef }) };
    }
    return channel === "settings:get" ? remoteSettings(result as Settings) : result;
  }

  private snapshot(sessionKey: string): RemoteSessionSnapshot | null {
    // liveRows 会同步发出缓冲中的增量，因此取完行再读 seq。
    const rows = this.deps.liveRows(sessionKey);
    if (!rows) return null;
    const page = this.livePage(sessionKey, rows);
    return {
      seq: this.seq,
      ...page,
      rows: this.remoteRows(page.rows, this.rowSource(sessionKey)),
      state: this.states.get(sessionKey) ?? null,
      permissions: [...this.permissions.values()].filter((event) => event.sessionKey === sessionKey),
    };
  }

  private mediaEvent(event: ChatRowsEvent): ChatRowsEvent {
    const source = this.rowSource(event.sessionKey);
    const reset = event.ops.find(op => op.op === "reset");
    const page = reset?.op === "reset" ? this.livePage(event.sessionKey, reset.rows) : undefined;
    return { ...event, ...(page?.earlierRows ? { earlierRows: page.earlierRows } : {}), ops: event.ops.map(op => op.op === "reset" ? { ...op, rows: this.remoteRows(page!.rows, source) }
      : op.op === "upsert" ? { ...op, row: this.remoteRows([op.row], source)[0]! } : op) };
  }

  private rowSource(sessionKey: string): RemoteMediaSource { return { sessionKey, projectPath: this.states.get(sessionKey)?.projectPath }; }
  private remoteRows(rows: readonly ConversationRow[], source: RemoteMediaSource): ConversationRow[] {
    return rows.map(row => this.tools.mapRow(this.media.mapRow(row, source), source));
  }

  private livePage(sessionKey: string, rows: ConversationRow[]): Pick<SessionLoadResult, "rows" | "earlierRows"> {
    const state = this.states.get(sessionKey);
    if (!state?.sessionId) return { rows };
    const ref = { agent: state.agent, id: state.sessionId, projectPath: state.projectPath };
    const page = remoteHistoryPage({ summary: null, rows }, ref);
    return { rows: page.rows, ...(page.earlierRows ? { earlierRows: page.earlierRows } : {}) };
  }

  private async mediaRows(source: RemoteMediaSource): Promise<readonly ConversationRow[]> {
    if ("sessionKey" in source) {
      if (source.projectPath && !this.deps.policy.projectPaths().includes(source.projectPath)) throw new RemoteMediaNotFound();
      return this.deps.liveRows(source.sessionKey) ?? [];
    }
    // 项目移除后，已签发的图片地址也必须失效；不向客户端透露原路径。
    if (!this.deps.policy.projectPaths().includes(source.ref.projectPath)) throw new RemoteMediaNotFound();
    if (!checkRemoteInvoke(this.deps.policy, "sessions:load", [source.ref])) throw new RemoteMediaNotFound();
    return (await this.deps.invoke("sessions:load", [source.ref]) as SessionLoadResult).rows;
  }

  /** 和 HTTP 路径复用同一套签名、来源、文件版本和 HTML 资源授权。 */
  private async readSessionAsset(command: Record<string, unknown>, sid: string) {
    if (typeof command.ref !== "string") throw new Error("资源引用无效");
    if (command.op === "media") {
      const image = await this.readImage(command.ref, command.thumbnail === true);
      return { bytes: image.body, type: image.type };
    }
    const response = await this.html.readDirect(command.ref, sid);
    if (response.status === 404) throw new RemoteReferenceNotFound("页面资源已失效，请刷新预览");
    if (!response.ok) throw new Error("无权读取页面资源或格式不支持");
    return { bytes: new Uint8Array(await response.arrayBuffer()), type: response.headers.get("content-type")! };
  }

  private async readImage(token: string, thumbnail: boolean) {
    const original = await this.media.read(token);
    if (!thumbnail) return original;
    const small = this.deps.thumbnail?.(original);
    if (original.fileBacked && (!small || small === original)) throw new HttpError(415, "该格式无法生成缩略图");
    return small ? { ...small, fileBacked: original.fileBacked } : original;
  }

  private async serveMedia(req: IncomingMessage, res: ServerResponse, pathname: string) {
    if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "Method not allowed");
    let image: RemoteImage;
    const thumbnail = new URL(req.url!, "http://localhost").searchParams.has("thumbnail");
    try { image = await this.readImage(pathname.slice(REMOTE_MEDIA_PATH.length + 1), thumbnail); }
    catch (error) {
      if (error instanceof RemoteReferenceNotFound || error instanceof HttpError) {
        res.setHeader("X-HCode-Media-Error", encodeURIComponent(error.message));
        throw new HttpError(error.status, error.message);
      }
      throw error;
    }
    if (this.capability(req) && new URL(req.url!, "http://localhost").searchParams.has("bounded") && image.body.length > AUTO_RELAY_LIMIT) {
      throw new HttpError(413, "超出自动中继上限，请使用文件下载");
    }
    const fileBacked = image.fileBacked;
    res.writeHead(200, { ...REMOTE_IMAGE_HEADERS, ...(fileBacked ? { "Cache-Control": "private, no-cache" } : {}), "Content-Type": image.type, "Content-Length": image.body.length });
    res.end(req.method === "HEAD" ? undefined : image.body);
  }

  private async serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string) {
    if (req.method !== "GET" && req.method !== "HEAD") throw new HttpError(405, "Method not allowed");
    const root = normalize(this.deps.staticDir) + sep;
    let relative: string;
    try {
      relative = decodeURIComponent(pathname === "/" ? "/index.html" : pathname);
    } catch {
      throw new HttpError(400, "Bad path");
    }
    const path = normalize(join(root, relative));
    if (!path.startsWith(root)) throw new HttpError(404, "Not found");
    let data: Buffer;
    try {
      data = await readFile(path);
    } catch {
      throw new HttpError(404, "Not found");
    }
    const type = CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
    const hashed = path.startsWith(join(root, HASHED_ASSET_DIR) + sep);
    const cacheControl = type.startsWith("text/html") ? "no-store" : hashed ? HASHED_ASSET_CACHE : STATIC_CACHE;
    const compressible = isCompressible(type, data.length);
    const encoding = compressible ? negotiateEncoding(req.headers["accept-encoding"]) : null;
    const body = encoding ? await this.compressStatic(path, data, encoding, hashed) : data;
    res.writeHead(200, {
      "Content-Type": type,
      "Content-Length": body.length,
      "Cache-Control": cacheControl,
      ...(compressible ? { Vary: "Accept-Encoding" } : {}),
      ...(encoding ? { "Content-Encoding": encoding } : {}),
    });
    res.end(req.method === "HEAD" ? undefined : body);
  }

  /** 只缓存带哈希的产物；index.html 等可能随构建变化的文件每次现场压缩。 */
  private compressStatic(path: string, data: Buffer, encoding: ContentEncoding, hashed: boolean): Promise<Buffer> {
    if (!hashed) return compress(data, encoding, "dynamic");
    const key = `${path}\0${encoding}`;
    let pending = this.compressedAssets.get(key);
    if (!pending) {
      pending = compress(data, encoding, "static");
      this.compressedAssets.set(key, pending);
      // 压缩失败不能留在缓存里，否则该文件之后每次都失败。
      pending.catch(() => this.compressedAssets.delete(key));
    }
    return pending;
  }
}

/** 经 nginx 子路径访问时，Cookie 只发给该路径，不带给同域名下的其他服务。 */
function cookiePath(req: IncomingMessage): string {
  const prefix = req.headers["x-forwarded-prefix"];
  return typeof prefix === "string" && /^\/[A-Za-z0-9._/-]*$/.test(prefix) ? `${prefix.replace(/\/+$/, "")}/` : "/";
}

function sessionCookie(req: IncomingMessage): string | undefined {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === COOKIE) return value.join("=");
  }
  return undefined;
}

/** 跨站表单无法附带自定义请求头，配合 SameSite Cookie 防止 CSRF。 */
function requireRemoteHeader(req: IncomingMessage) {
  if (req.headers["x-hcode-remote"] !== "1") throw new HttpError(403, "缺少请求头");
}

async function readBody(req: IncomingMessage, limit: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, "请求过大");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const body = await readBody(req, limit);
  try {
    const value: unknown = JSON.parse(body.toString("utf8"));
    if (!value || typeof value !== "object") throw new Error();
    return value;
  } catch {
    throw new HttpError(400, "请求格式错误");
  }
}

/** invoke 结果可能是整段对话快照，按客户端支持的编码压缩后发送。 */
async function sendCompressedJson(req: IncomingMessage, res: ServerResponse, value: unknown) {
  const body = Buffer.from(JSON.stringify(value));
  const type = "application/json; charset=utf-8";
  const encoding = isCompressible(type, body.length) ? negotiateEncoding(req.headers["accept-encoding"]) : null;
  const payload = encoding ? await compress(body, encoding, "dynamic") : body;
  res.writeHead(200, {
    "Content-Type": type,
    "Content-Length": payload.length,
    Vary: "Accept-Encoding",
    ...(encoding ? { "Content-Encoding": encoding } : {}),
  });
  res.end(payload);
}

function sendJson(res: ServerResponse, status: number, value: unknown) {
  const body = JSON.stringify(value);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}
