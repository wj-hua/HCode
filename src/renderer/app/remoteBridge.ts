// 远程操控：普通浏览器里没有 preload，window.hcode 改由 HTTP + SSE 实现。
// 断线重连后先取活动会话列表，再逐个会话取快照覆盖本地内容；快照 seq 之前的事件丢弃，避免流式文字重复。
import { ResourceClient, type VisionUploadProgress } from "./remote/sessionClient";
import { recentApiSelections } from "@hcode/shared/apiChannels";
import { RESOURCE_READS } from "@hcode/shared/sessionResources";
import { EVENT_CHANNELS, type EventChannel, type HCodeBridge, type InvokeChannel, type InvokeMap } from "@hcode/shared/ipc";
import { BLOCK_PATH, DIRECT_BLOCK, HASH_SIZE, type DirectFamily, type DirectCapability, type ExchangeBlock } from "@hcode/shared/directTransfer";
import type { RemoteOnlyInvokeMap, RemoteSessionSnapshot } from "@hcode/shared/remoteControl";
import type { ChatStateEvent, PermissionRequestEvent, SessionRef, SessionLoadResult, Settings, SettingsPatch } from "@hcode/shared/types";

const HEADERS = { "Content-Type": "application/json", "X-HCode-Remote": "1" };
const REMOTE_THEME_KEY = "hcode-remote-theme";

function readRemoteTheme(): Settings["theme"] {
  try {
    const theme = localStorage.getItem(REMOTE_THEME_KEY);
    if (theme === "system" || theme === "light" || theme === "dark") return theme;
  } catch { /* 浏览器禁用存储时仍可在当前页面切换主题。 */ }
  return "dark";
}

/** 本机专用功能在远程返回空结果，界面按“没有数据”显示，不弹错误。 */
const EMPTY_RESULTS: Partial<Record<InvokeChannel, unknown>> = {
  "collaboration:presentation": { entries: [], errors: [] },
  "collaboration:recoveryIssues": [],
  "collaboration:list": [],
  "collaboration:capabilities": [],
  "collaboration:draftList": [],
  "collaboration:codeDraftList": [],
  "collaboration:expertDraftList": [],
  "agentInvocation:list": [],
  "git:worktree": null,
};

export class RemoteUnauthorizedError extends Error {}

export interface StageAttachmentProgress {
  phase: "uploading" | "saving";
  loaded: number;
  total: number;
}

export interface RemoteSubmitProgress {
  phase: "connecting" | "uploading" | "processing";
  route: "direct" | "cloud";
  family?: DirectFamily;
  loaded: number;
  total: number;
  bytesPerSecond?: number;
  cancellable: boolean;
}

/** 计算实时上传速率；通道切换时重置采样窗口，避免跨阶段失真。 */
function createRateMeter() {
  let since = performance.now();
  let initial = 0;
  let rate: number | undefined;
  return {
    reset(loaded = 0) {
      since = performance.now();
      initial = loaded;
      rate = undefined;
    },
    sample(loaded: number) {
      const now = performance.now();
      if (now - since >= 400) {
        rate = Math.max(0, loaded - initial) * 1000 / (now - since);
        since = now;
        initial = loaded;
      }
      return rate;
    },
  };
}

/**
 * 经 XHR 提交 JSON 请求并回报上传字节进度。
 * 请求体全部发出后进入主机处理态，忽略 userSignal 以免主机已开始执行却前端误取消；
 * transportSignal（登出/断连）仍可随时中止。
 */
function postJsonWithProgress(
  path: string,
  body: unknown,
  onUpload: (event: { loaded: number; total: number; done: boolean }) => void,
  userSignal?: AbortSignal,
  transportSignal?: AbortSignal,
): Promise<unknown> {
  if (typeof XMLHttpRequest === "undefined") {
    const signal = userSignal && transportSignal
      ? AbortSignal.any([userSignal, transportSignal])
      : (userSignal ?? transportSignal);
    const total = new TextEncoder().encode(JSON.stringify(body)).byteLength;
    onUpload({ loaded: 0, total, done: false });
    return post(path, body, signal).then((result) => {
      onUpload({ loaded: total, total, done: true });
      return result;
    });
  }
  return new Promise((resolve, reject) => {
    userSignal?.throwIfAborted();
    transportSignal?.throwIfAborted();
    const payload = JSON.stringify(body);
    const estimatedTotal = new TextEncoder().encode(payload).byteLength;
    const xhr = new XMLHttpRequest();
    xhr.open("POST", path);
    for (const [name, value] of Object.entries(HEADERS)) xhr.setRequestHeader(name, value);
    xhr.responseType = "json";
    let uploadDone = false;
    let settled = false;
    const cleanup = () => {
      userSignal?.removeEventListener("abort", onUserAbort);
      transportSignal?.removeEventListener("abort", onTransportAbort);
    };
    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const finishResolve = (value: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const onUserAbort = () => {
      if (!uploadDone) xhr.abort();
    };
    const onTransportAbort = () => {
      xhr.abort();
    };
    userSignal?.addEventListener("abort", onUserAbort, { once: true });
    transportSignal?.addEventListener("abort", onTransportAbort, { once: true });
    onUpload({ loaded: 0, total: estimatedTotal, done: false });
    xhr.upload.onprogress = (event) => {
      const total = event.lengthComputable && event.total > 0 ? event.total : estimatedTotal;
      onUpload({ loaded: Math.min(total, event.loaded), total, done: false });
    };
    xhr.upload.onload = () => {
      uploadDone = true;
      onUpload({ loaded: estimatedTotal, total: estimatedTotal, done: true });
    };
    xhr.onload = () => {
      const data = (xhr.response ?? {}) as { ok?: boolean; result?: unknown; error?: string };
      if (xhr.status === 401 && path === "api/invoke") {
        finishReject(new RemoteUnauthorizedError(data.error ?? "需要登录"));
      } else if (xhr.status < 200 || xhr.status >= 300 || !data.ok) {
        finishReject(new Error(data.error ?? `请求失败（${xhr.status}）`));
      } else {
        finishResolve(data.result);
      }
    };
    xhr.onerror = () => finishReject(new Error("网络连接中断"));
    xhr.onabort = () => {
      const reason = transportSignal?.aborted
        ? transportSignal.reason
        : (userSignal?.reason ?? new DOMException("已取消发送", "AbortError"));
      finishReject(reason);
    };
    xhr.send(payload);
  });
}

/** 中继上传块走 XHR 以回报块内实时发送字节，不改变主机逐块校验与断点语义。 */
function postRelayBlockWithProgress(
  block: { id: string; relayId: string; offset: number; data: Uint8Array<ArrayBuffer> },
  signal: AbortSignal,
  onUploadProgress: (loaded: number, total: number) => void,
): Promise<Uint8Array<ArrayBuffer> | { offset: number; path?: string }> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const total = block.data.byteLength;
    const xhr = new XMLHttpRequest();
    xhr.open("POST", BLOCK_PATH);
    xhr.timeout = 90_000;
    xhr.responseType = "arraybuffer";
    for (const [name, value] of Object.entries(HEADERS)) xhr.setRequestHeader(name, value);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("X-HCode-File", block.id);
    xhr.setRequestHeader("X-HCode-Relay", block.relayId);
    xhr.setRequestHeader("X-HCode-Offset", String(block.offset));
    const onAbort = () => xhr.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    xhr.upload.onprogress = (event) => {
      const denom = event.lengthComputable && event.total > 0 ? event.total : total;
      onUploadProgress(Math.min(denom, event.loaded), denom);
    };
    xhr.upload.onload = () => {
      onUploadProgress(total, total);
    };
    xhr.onload = () => {
      cleanup();
      const contentType = xhr.getResponseHeader("content-type") ?? "";
      const buffer = xhr.response instanceof ArrayBuffer ? xhr.response : new ArrayBuffer(0);
      if (xhr.status >= 200 && xhr.status < 300 && contentType.startsWith("application/octet-stream")) {
        if (buffer.byteLength > DIRECT_BLOCK + HASH_SIZE) {
          reject(new Error("中继响应超限"));
          return;
        }
        resolve(new Uint8Array(buffer));
        return;
      }
      let data: { ok?: boolean; result?: { offset?: unknown; path?: string }; error?: string } | null = null;
      try {
        data = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer)));
      } catch { data = null; }
      if (xhr.status < 200 || xhr.status >= 300 || !data?.ok || !Number.isSafeInteger(data.result?.offset)) {
        reject(new Error(data?.error ?? "中继请求失败，请检查网络和登录状态"));
        return;
      }
      resolve(data.result as { offset: number; path?: string });
    };
    xhr.onerror = () => { cleanup(); reject(new Error("中继请求失败，请检查网络和登录状态")); };
    xhr.ontimeout = () => { cleanup(); reject(new Error("中继上传超时，请重试")); };
    xhr.onabort = () => { cleanup(); reject(signal.reason ?? new DOMException("已取消上传", "AbortError")); };
    xhr.send(block.data);
  });
}

async function post(path: string, body: unknown, signal?: AbortSignal, onCapability?: (value?: DirectCapability) => void): Promise<unknown> {
  const response = await fetch(path, { method: "POST", headers: HEADERS, credentials: "same-origin", body: JSON.stringify(body), signal });
  const data = await response.json().catch(() => ({})) as { ok?: boolean; result?: unknown; error?: string; directFiles?: DirectCapability };
  if (response.status === 401 && path === "api/invoke") throw new RemoteUnauthorizedError(data.error ?? "需要登录");
  if (!response.ok || !data.ok) throw new Error(data.error ?? `请求失败（${response.status}）`);
  const value = data.directFiles;
  onCapability?.(value && typeof value.nodeId === "string" && value.nodeId && typeof value.nodeName === "string" ? value : undefined);
  return data.result;
}

/** 附件暂存走同一个 invoke 接口；fetch 拿不到上传进度，这里改用 XHR。 */
function stageAttachment(
  file: { name: string; data: string },
  onProgress: (progress: StageAttachmentProgress) => void,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const payload = JSON.stringify({ channel: "fs:stageAttachment", args: [file] });
    const estimatedTotal = new TextEncoder().encode(payload).byteLength;
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "api/invoke");
    for (const [name, value] of Object.entries(HEADERS)) xhr.setRequestHeader(name, value);
    xhr.responseType = "json";
    onProgress({ phase: "uploading", loaded: 0, total: estimatedTotal });
    xhr.upload.onprogress = (event) => {
      const total = event.lengthComputable && event.total > 0 ? event.total : estimatedTotal;
      onProgress({ phase: "uploading", loaded: Math.min(total, event.loaded), total });
    };
    xhr.upload.onload = () => {
      onProgress({ phase: "saving", loaded: estimatedTotal, total: estimatedTotal });
    };
    xhr.onload = () => {
      const data = (xhr.response ?? {}) as { ok?: boolean; result?: unknown; error?: string };
      if (xhr.status === 401) {
        location.reload();
        reject(new RemoteUnauthorizedError(data.error ?? "需要登录"));
      } else if (xhr.status < 200 || xhr.status >= 300 || !data.ok) {
        reject(new Error(data.error ?? `请求失败（${xhr.status}）`));
      } else {
        resolve(data.result as string);
      }
    };
    xhr.onerror = () => reject(new Error("网络连接中断"));
    xhr.onabort = () => reject(signal?.reason ?? new DOMException("已取消上传", "AbortError"));
    signal?.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(payload);
  });
}

export function remoteLogin(token: string): Promise<unknown> {
  return post("api/login", { token }, AbortSignal.timeout(15_000));
}

/** 浅合并到第二层，与主进程按 CLI 合并设置的效果一致。 */
function mergeLocal(settings: Settings, patch: SettingsPatch): Settings {
  const next = { ...settings } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const current = next[key];
    next[key] = value && typeof value === "object" && !Array.isArray(value) && current && typeof current === "object"
      ? { ...current, ...value }
      : value;
  }
  if (patch.lastSelectedModels?.api) {
    next.recentApiModels = recentApiSelections(settings.recentApiModels, patch.lastSelectedModels.api);
  }
  return next as unknown as Settings;
}

type Frame = { channel: EventChannel; payload: unknown; id: number };
/** syncing：事件流已连上、界面可操作，但仍有会话快照在下载，这些会话的内容可能暂时落后。 */
export type RemoteConnectionState = "connecting" | "syncing" | "connected" | "disconnected";

const LIVE_TIMEOUT_MS = 15_000;
/** 长对话快照经慢隧道可能要几十秒；超时只用来发现卡死的请求，不能按普通接口设得太短。 */
const SNAPSHOT_TIMEOUT_MS = 60_000;
const CALL_TIMEOUTS: Partial<Record<string, number>> = { "chat:live": LIVE_TIMEOUT_MS, "chat:snapshot": SNAPSHOT_TIMEOUT_MS };
const EVENT_RETRY_MS = 3000;
const LOGIN_CHECK_RETRY_MS = 5000;
const SNAPSHOT_RETRY_BASE_MS = 3000;
const SNAPSHOT_RETRY_MAX_MS = 30_000;

export function createRemoteBridge(): HCodeBridge & {
  connect(signal?: AbortSignal): Promise<void>;
  disconnect(): void;
  onConnectionChange(listener: (state: RemoteConnectionState) => void): () => void;
  loadEarlier(ref: SessionRef, beforeRowId: number): Promise<SessionLoadResult>;
  setViewedSessions(keys: string[]): void;
  stageAttachment: typeof stageAttachment;
  invokeWithProgress<K extends "chat:send" | "chat:steer">(
    channel: K,
    args: InvokeMap[K][0],
    onProgress: (progress: RemoteSubmitProgress) => void,
    signal?: AbortSignal,
  ): Promise<InvokeMap[K][1]>;
  readonly directFiles?: DirectCapability;
  readonly resources?: ResourceClient;
  readonly directSignal: AbortSignal;
  exchangeBlock: ExchangeBlock;
  directRequest(body: object, signal?: AbortSignal): Promise<unknown>;
  readTextPage(path: string, offset: number, version?: string): Promise<import("@hcode/shared/remoteControl").RemoteTextPage>;
  imageUrl(path: string): Promise<string>;
  loadToolDetails(ref: string, signal?: AbortSignal): Promise<import("@hcode/shared/types").ConversationRow & { kind: "toolCall" }>;
  refreshSession(sessionKey: string): Promise<void>;
  refreshHistory(ref: SessionRef, firstRowId?: number): Promise<SessionLoadResult>;
} {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const latestStates = new Map<string, ChatStateEvent>();
  const emit = (channel: EventChannel, payload: unknown) => {
    if (channel === "chat:state") {
      const state = payload as ChatStateEvent;
      latestStates.set(state.sessionKey, state);
    }
    for (const listener of listeners.get(channel) ?? []) listener(payload);
  };
  // 设置改动只在本页面生效：主题、模型选择不影响电脑上的 HCode。
  let settings: Settings | null = null;
  const pendingPermissions = new Map<string, PermissionRequestEvent>();
  const viewedSessions = new Set<string>();
  const snapshotRequests = new Map<string, AbortController>();
  const clientId = crypto.randomUUID();
  const floors = new Map<string, number>();
  /** 事件流刚连上、活动会话列表返回前收到的全部事件。 */
  let buffer: Frame[] | null = null;
  /** 等待快照的会话 → 本次快照请求发出后收到的该会话事件，快照到达后按 seq 过滤再补发。 */
  const awaiting = new Map<string, Frame[]>();
  const snapshotTimers = new Set<ReturnType<typeof setTimeout>>();
  let source: EventSource | null = null;
  let eventRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let syncGeneration = 0;
  let resources: ResourceClient | undefined;
  const directRequest = async (body: object, signal?: AbortSignal) => {
    if (!capability) throw new Error("当前连接不支持直传");
    const timeout = AbortSignal.timeout(15_000);
    return post("api/direct", body, signal ? AbortSignal.any([signal, timeout]) : timeout);
  };
  let capability: DirectCapability | undefined;
  let directController: AbortController | undefined;
  let connection: RemoteConnectionState = "disconnected";
  const connectionListeners = new Set<(state: RemoteConnectionState) => void>();
  const setConnection = (state: RemoteConnectionState) => {
    connection = state;
    for (const listener of connectionListeners) listener(state);
  };

  const call = async (channel: string, args: unknown[], signal?: AbortSignal) => {
    const timeout = CALL_TIMEOUTS[channel];
    const signals = [signal, timeout ? AbortSignal.timeout(timeout) : undefined].filter((item): item is AbortSignal => item !== undefined);
    try {
      const client = resources;
      if (client && directController) signals.push(directController.signal);
      const current = signals.length ? AbortSignal.any(signals) : undefined;
      if (client && RESOURCE_READS.has(channel)) {
        const result = await client.read(channel, args, current);
        if (result) return result.value;
      }
      const staged = client && await client.vision(channel, args, current);
      return await post("api/invoke", { channel, ...staged, args: staged?.args ?? args }, current);
    } catch (error) {
      // 口令被重新生成或电脑上关闭了远程操控：回到登录页。
      if (error instanceof RemoteUnauthorizedError) location.reload();
      throw error;
    }
  };

  const deliver = (frame: Frame) => {
    const { channel, payload, id } = frame;
    const sessionKey = (payload as { sessionKey?: unknown } | null)?.sessionKey;
    if (channel === "chat:rows" && typeof sessionKey === "string" && !viewedSessions.has(sessionKey)) return;
    if (typeof sessionKey === "string") {
      const waiting = awaiting.get(sessionKey);
      if (waiting) {
        waiting.push(frame);
        return;
      }
      if (id <= (floors.get(sessionKey) ?? 0)) return;
    }
    if (channel === "permission:requested") {
      const event = payload as PermissionRequestEvent;
      pendingPermissions.set(event.interactionId, event);
    } else if (channel === "permission:resolved") {
      pendingPermissions.delete((payload as { interactionId: string }).interactionId);
    }
    emit(channel, payload);
  };

  /** 作废进行中的同步：迟到的旧快照按代次丢弃，等待中的快照重试一并取消。 */
  const cancelSync = () => {
    syncGeneration++;
    buffer = null;
    awaiting.clear();
    for (const controller of snapshotRequests.values()) controller.abort();
    snapshotRequests.clear();
    for (const timer of snapshotTimers) clearTimeout(timer);
    snapshotTimers.clear();
  };

  /** 断线期间已在电脑上处理掉的审批不会再出现在快照里，补发 resolved 让界面关闭审批卡片。 */
  const resolveMissingPermissions = (inScope: (sessionKey: string) => boolean, current: PermissionRequestEvent[]) => {
    const kept = new Set(current.map((permission) => permission.interactionId));
    for (const [interactionId, permission] of pendingPermissions) {
      const sessionKey = permission.sessionKey;
      if (!inScope(sessionKey) || kept.has(interactionId)) continue;
      pendingPermissions.delete(interactionId);
      emit("permission:resolved", { sessionKey, interactionId });
    }
  };

  const applySnapshot = (state: ChatStateEvent, snapshot: RemoteSessionSnapshot | null) => {
    const { sessionKey } = state;
    const frames = awaiting.get(sessionKey) ?? [];
    awaiting.delete(sessionKey);
    resolveMissingPermissions((key) => key === sessionKey, snapshot?.permissions ?? []);
    // 快照为空表示会话在取列表后已结束，只补发期间收到的事件。
    if (snapshot) {
      floors.set(sessionKey, snapshot.seq);
      emit("chat:state", snapshot.state ?? state);
      emit("chat:rows", { sessionKey, ops: [{ op: "reset", rows: snapshot.rows }], ...(snapshot.earlierRows ? { earlierRows: snapshot.earlierRows } : {}) });
      for (const permission of snapshot.permissions) {
        pendingPermissions.set(permission.interactionId, permission);
        emit("permission:requested", permission);
      }
    }
    for (const frame of frames) deliver(frame);
    if (awaiting.size === 0) setConnection("connected");
  };

  /**
   * 单个会话的快照失败只退避重试它自己，不断开事件流、不影响其他会话。
   * 每次请求前清空该会话的暂存事件：新快照在请求到达电脑后生成，已包含此前的所有事件。
   */
  const syncSession = async (events: EventSource, generation: number, state: ChatStateEvent, attempt = 0, manual = false): Promise<void> => {
    const controller = new AbortController();
    const current = () => source === events && generation === syncGeneration && viewedSessions.has(state.sessionKey) && snapshotRequests.get(state.sessionKey) === controller;
    snapshotRequests.get(state.sessionKey)?.abort();
    snapshotRequests.set(state.sessionKey, controller);
    awaiting.set(state.sessionKey, []);
    try {
      const snapshot = await call("chat:snapshot", [state.sessionKey], controller.signal) as RemoteSessionSnapshot | null;
      if (!current()) { if (manual) throw new Error("连接已变化，请重新刷新"); return; }
      applySnapshot(state, snapshot);
    } catch (error) {
      if (manual) {
        if (current()) {
          const frames = awaiting.get(state.sessionKey) ?? [];
          awaiting.delete(state.sessionKey);
          for (const frame of frames) deliver(frame);
          if (awaiting.size === 0) setConnection("connected");
        }
        throw error;
      }
      if (!current()) return;
      const timer = setTimeout(() => {
        snapshotTimers.delete(timer);
        if (source === events && generation === syncGeneration && viewedSessions.has(state.sessionKey) && awaiting.has(state.sessionKey) && !snapshotRequests.has(state.sessionKey)) void syncSession(events, generation, state, attempt + 1);
      }, Math.min(SNAPSHOT_RETRY_BASE_MS * 2 ** attempt, SNAPSHOT_RETRY_MAX_MS));
      snapshotTimers.add(timer);
    } finally {
      if (snapshotRequests.get(state.sessionKey) === controller) snapshotRequests.delete(state.sessionKey);
    }
  };

  /** 每次（重新）连上事件流：先取活动会话列表并立即更新运行状态，再按会话各自取快照补齐内容。 */
  const resync = async (events: EventSource) => {
    cancelSync();
    const generation = syncGeneration;
    buffer = [];
    setConnection("syncing");
    let live: RemoteOnlyInvokeMap["chat:live"][1];
    try {
      live = await call("chat:live", []) as RemoteOnlyInvokeMap["chat:live"][1];
    } catch {
      // 连列表都取不到说明请求通道不可用：重开事件流，连上后整体重来，不能停在假的已连接状态。
      if (source !== events || generation !== syncGeneration) return;
      setConnection("disconnected");
      if (eventRetryTimer) clearTimeout(eventRetryTimer);
      eventRetryTimer = setTimeout(() => {
        eventRetryTimer = null;
        if (source === events) openEvents();
      }, EVENT_RETRY_MS);
      return;
    }
    if (source !== events || generation !== syncGeneration) return;
    latestStates.clear();
    floors.clear();
    const liveKeys = new Set(live.map((state) => state.sessionKey));
    resolveMissingPermissions((key) => !liveKeys.has(key), []);
    for (const state of live) {
      emit("chat:state", state);
      if (viewedSessions.has(state.sessionKey)) syncSession(events, generation, state);
    }
    emit("sessions:indexChanged", { projectPaths: [] });
    const frames = buffer ?? [];
    buffer = null;
    for (const frame of frames) deliver(frame);
    if (awaiting.size === 0) setConnection("connected");
  };

  const openEvents = () => {
    if (eventRetryTimer) clearTimeout(eventRetryTimer);
    eventRetryTimer = null;
    source?.close();
    cancelSync();
    setConnection("connecting");
    const query = new URLSearchParams({ clientId });
    for (const key of viewedSessions) query.append("sessionKey", key);
    const events = new EventSource(`api/events?${query}`);
    source = events;
    // 每次（重新）连上都会先收到 hello，在此对齐断线期间错过的内容。
    events.addEventListener("hello", (message) => {
      if (source !== events) return;
      if (eventRetryTimer) clearTimeout(eventRetryTimer);
      eventRetryTimer = null;
      const hello = JSON.parse((message as MessageEvent<string>).data) as { permissions?: PermissionRequestEvent[] };
      if (hello.permissions) {
        resolveMissingPermissions(() => true, hello.permissions);
        for (const permission of hello.permissions) {
          pendingPermissions.set(permission.interactionId, permission);
          emit("permission:requested", permission);
        }
      }
      void resync(events);
    });
    for (const channel of EVENT_CHANNELS) {
      events.addEventListener(channel, (message) => {
        if (source !== events) return;
        const frame = { channel, payload: JSON.parse((message as MessageEvent<string>).data), id: Number((message as MessageEvent).lastEventId) || 0 };
        if (buffer) buffer.push(frame);
        else deliver(frame);
      });
    }
    events.onerror = () => {
      if (source !== events) return;
      cancelSync();
      setConnection("disconnected");
      if (events.readyState !== EventSource.CLOSED) return;
      // 浏览器不再自动重连（如服务返回 401）：检查登录后重新连接。
      eventRetryTimer = setTimeout(() => {
        eventRetryTimer = null;
        if (source !== events) return;
        void call("chat:live", []).then(
          () => { if (source === events) openEvents(); },
          () => {
            if (source === events) eventRetryTimer = setTimeout(() => {
              eventRetryTimer = null;
              if (source === events) openEvents();
            }, LOGIN_CHECK_RETRY_MS);
          },
        );
      }, EVENT_RETRY_MS);
    };
  };

  return {
    /** 只订阅当前查看的内容；切换时重建事件流并取消旧下载，hello 会补齐状态和审批。 */
    setViewedSessions(keys) {
      const next = new Set(keys);
      if (next.size === viewedSessions.size && [...next].every(key => viewedSessions.has(key))) return;
      viewedSessions.clear();
      for (const key of next) viewedSessions.add(key);
      if (source) openEvents();
    },
    async loadEarlier(ref, beforeRowId) {
      return await call("sessions:page", [ref, beforeRowId]) as SessionLoadResult;
    },
    async readTextPage(path, offset, version) {
      const page = await call("preview:textPage", [path, offset, version]);
      if (!page) throw new Error("文件已不存在，请刷新预览");
      return page as import("@hcode/shared/remoteControl").RemoteTextPage;
    },
    async imageUrl(path) { return await call("preview:imageUrl", [path]) as string; },
    async loadToolDetails(ref, signal) { return await call("tools:detail", [ref], signal) as import("@hcode/shared/types").ConversationRow & { kind: "toolCall" }; },
    async refreshSession(sessionKey) {
      const state = latestStates.get(sessionKey);
      if (!source || !state || !viewedSessions.has(sessionKey)) throw new Error("当前会话尚未连接，请重试");
      await syncSession(source, syncGeneration, state, 0, true);
    },
    async refreshHistory(ref, firstRowId) { return await call("sessions:refresh", [ref, firstRowId]) as SessionLoadResult; },
    remote: true,
    stageAttachment,
    async invokeWithProgress(channel, args, onProgress, signal) {
      const transportSignal = directController?.signal;
      const meter = createRateMeter();
      try {
        const client = resources;
        if (client) {
          const visionSignal = signal && transportSignal
            ? AbortSignal.any([signal, transportSignal])
            : (signal ?? transportSignal);
          let lastTotal = 0;
          const onVisionProgress = (progress: VisionUploadProgress) => {
            lastTotal = progress.total;
            if (progress.phase === "connecting") {
              meter.reset(0);
              onProgress({
                phase: "connecting",
                route: "direct",
                loaded: 0,
                total: progress.total,
                cancellable: true,
              });
              return;
            }
            if (progress.loaded === 0 && progress.phase === "uploading") meter.reset(0);
            const bytesPerSecond = progress.phase === "uploading" ? meter.sample(progress.loaded) : undefined;
            onProgress({
              phase: progress.phase,
              route: "direct",
              family: client.snapshot().family,
              loaded: progress.loaded,
              total: progress.total,
              bytesPerSecond,
              cancellable: progress.cancellable,
            });
          };
          const staged = await client.vision(channel, args, visionSignal, onVisionProgress);
          if (staged) {
            onProgress({
              phase: "processing",
              route: "direct",
              family: client.snapshot().family,
              loaded: lastTotal,
              total: lastTotal,
              cancellable: false,
            });
            // 图片已暂存并进入最终提交，只受会话断连控制，不再响应用户取消避免状态错位。
            return await post("api/invoke", { channel, ...staged, args: staged.args }, transportSignal) as never;
          }
        }
        signal?.throwIfAborted();
        meter.reset(0);
        return await postJsonWithProgress(
          "api/invoke",
          { channel, args },
          ({ loaded, total, done }) => {
            onProgress({
              phase: done ? "processing" : "uploading",
              route: "cloud",
              loaded,
              total,
              bytesPerSecond: done ? undefined : meter.sample(loaded),
              cancellable: !done,
            });
          },
          signal,
          transportSignal,
        ) as never;
      } catch (error) {
        if (error instanceof RemoteUnauthorizedError) location.reload();
        throw error;
      }
    },
    get directFiles() { return capability; },
    get directSignal() { return (directController ??= new AbortController()).signal; },
    async exchangeBlock(block, signal, onUploadProgress) {
      if (!capability) throw new Error("当前连接不支持文件中继");
      if (block.data.byteLength > 0 && onUploadProgress && typeof XMLHttpRequest !== "undefined") {
        return postRelayBlockWithProgress(block, signal, onUploadProgress);
      }
      const response = await fetch(BLOCK_PATH, {
        method: "POST", credentials: "same-origin", signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
        headers: {
          ...HEADERS, "Content-Type": "application/octet-stream", "X-HCode-File": block.id,
          "X-HCode-Relay": block.relayId, "X-HCode-Offset": String(block.offset),
        },
        body: block.data,
      });
      if (response.ok && response.headers.get("content-type") === "application/octet-stream") {
        if (Number(response.headers.get("content-length")) > DIRECT_BLOCK + HASH_SIZE) throw new Error("中继响应超限");
        return new Uint8Array(await response.arrayBuffer());
      }
      const data = await response.json().catch(() => null);
      if (!response.ok || !data?.ok || !Number.isSafeInteger(data.result?.offset)) {
        throw new Error(data?.error ?? "中继请求失败，请检查网络和登录状态");
      }
      return data.result;
    },
    directRequest,
    get resources() { return resources; },
    onConnectionChange(listener) {
      connectionListeners.add(listener);
      listener(connection);
      return () => { connectionListeners.delete(listener); };
    },
    disconnect() {
      directController?.abort();
      resources = undefined;
      directController = undefined;
      capability = undefined;
      source?.close();
      cancelSync();
      source = null;
      if (eventRetryTimer) clearTimeout(eventRetryTimer);
      eventRetryTimer = null;
      setConnection("disconnected");
    },
    platform: "linux",
    getPathForFile: () => null,
    on(channel, listener) {
      const set = listeners.get(channel) ?? new Set();
      listeners.set(channel, set);
      set.add(listener as (payload: unknown) => void);
      if (channel === "chat:state") for (const state of latestStates.values()) (listener as (payload: unknown) => void)(state);
      if (channel === "permission:requested") for (const permission of pendingPermissions.values()) (listener as (payload: unknown) => void)(permission);
      return () => set.delete(listener as (payload: unknown) => void);
    },
    async invoke(channel, ...args) {
      if (channel in EMPTY_RESULTS) return EMPTY_RESULTS[channel] as never;
      switch (channel) {
        case "fs:readMedia": {
          // HTTP JSON 不保留 Uint8Array；专用文件接口返回有界的 base64 内容。
          const encoded = await call(channel, args) as string | null;
          return (encoded === null ? null : Uint8Array.from(atob(encoded), character => character.charCodeAt(0))) as never;
        }
        case "sessions:load":
          return await call((args[1] as { complete?: boolean } | undefined)?.complete ? "sessions:load" : "sessions:page", [args[0]]) as never;
        case "settings:get":
          settings ??= { ...await call(channel, args) as Settings, theme: readRemoteTheme() };
          return settings as never;
        case "settings:set":
          settings = mergeLocal(settings ?? { ...await call("settings:get", []) as Settings, theme: readRemoteTheme() }, args[0] as SettingsPatch);
          if ((args[0] as SettingsPatch).theme) {
            try { localStorage.setItem(REMOTE_THEME_KEY, settings.theme); } catch { /* 存储不可用时只保留当前页面的设置。 */ }
          }
          return settings as never;
        case "app:copyText":
          await navigator.clipboard.writeText(args[0] as string);
          return undefined as never;
        case "app:openExternal":
          if (/^(https?|mailto):/i.test(args[0] as string)) window.open(args[0] as string, "_blank", "noopener");
          return undefined as never;
        // 电脑上的会话由电脑管理，手机关闭视图不结束它。
        case "chat:close":
        case "app:focusWindow":
          return undefined as never;
        default:
          return await call(channel, args) as never;
      }
    },
    /** 登录有效时打开事件流；未登录抛出 RemoteUnauthorizedError。 */
    async connect(signal) {
      setConnection("connecting");
      const timeout = AbortSignal.timeout(LIVE_TIMEOUT_MS);
      directController?.abort();
      resources = undefined;
      directController = undefined;
      capability = undefined;
      const controller = directController = new AbortController();
      const login = AbortSignal.any(signal ? [signal, timeout, controller.signal] : [timeout, controller.signal]);
      await post("api/invoke", { channel: "chat:live", args: [] }, login, value => {
        if (login.aborted) return;
        capability = value;
        if (value?.resources === true && globalThis.isSecureContext) {
          resources = new ResourceClient(directRequest, controller.signal, value);
          resources.warm();
        }
      });
      login.throwIfAborted();
      openEvents();
    },
  };
}
