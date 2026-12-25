// 仅已认证的云远程页面暴露直传。队列按本次登录、项目和草稿区分，切换视图不串附件。
import { useCallback, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import type { FileInput } from "@hcode/shared/types";
import { toast } from "@/components/ui/toast.js";
import { remoteBridge } from "../bridge";
import { DirectQueue, type DirectItem } from "./directJobs";
import type { DirectLinkPhase, DirectLinkState } from "./sessionClient";
export type { DirectItem } from "./directJobs";
export type { DirectLinkPhase, DirectLinkState } from "./sessionClient";

export interface DirectLinkStatus {
  phase: DirectLinkPhase;
  label: string;
  detail: string;
}

const queues = new WeakMap<object, Map<string, DirectQueue>>();
const empty: DirectItem[] = [];
const snapshot = () => empty;
const subscribe = () => () => {};
const IDLE_LINK_STATE: DirectLinkState = { phase: "idle" };
const UNSUPPORTED_LINK_STATE: DirectLinkState = { phase: "unsupported", detail: "当前浏览器不支持设备直连" };
const defaultLinkSnapshot = () => (typeof RTCPeerConnection === "undefined" ? UNSUPPORTED_LINK_STATE : IDLE_LINK_STATE);

/** 结合当前传输队列与资源通道实时状态，生成可供菜单展示的直连状态。 */
export function resolveDirectLinkStatus(
  resourceState: DirectLinkState,
  items: readonly DirectItem[],
  supportsDirect = typeof RTCPeerConnection !== "undefined",
): DirectLinkStatus {
  const active = items.filter(item => item.phase === "transferring" || item.phase === "verifying");
  const direct = active.filter(item => item.route === "direct");
  if (direct.length && active.some(item => item.route === "relay")) {
    return { phase: "connected", label: "直连和云中继", detail: "各文件的传输方式见任务列表" };
  }
  if (direct.length) {
    // 多条文件通道可以选中不同地址族，不用资源预连接或首个文件代表全部任务。
    const family = direct[0]?.family;
    const prefix = family && direct.every(item => item.family === family) ? family + " " : "";
    return { phase: "connected", label: prefix + "直连传输中", detail: "正在通过设备直连通道传输文件" };
  }
  if (items.some((item) => item.phase === "confirmRelay")) {
    return { phase: "fallback", label: "直连暂不可用", detail: "大文件正等待确认是否改走云中继" };
  }
  if (items.some((item) => item.route === "relay" && (item.phase === "connecting" || item.phase === "transferring" || item.phase === "verifying"))) {
    return { phase: "fallback", label: "当前走云中继", detail: "直连暂不可用，恢复直连后将自动切回" };
  }
  if (items.some((item) => item.phase === "connecting" && item.route !== "relay")) {
    return { phase: "connecting", label: "正在建立直连…", detail: "正在尝试与目标电脑建立点对点连接" };
  }
  if (!supportsDirect || resourceState.phase === "unsupported") {
    return {
      phase: "unsupported",
      label: "不支持直连",
      detail: resourceState.detail ?? "当前浏览器不支持设备直连，将使用云中继",
    };
  }
  switch (resourceState.phase) {
    case "connected":
      return { phase: "connected", label: resourceState.family ? resourceState.family + " 直连已就绪" : "直连已就绪",
        detail: resourceState.detail ?? "设备直连通道已连通，大文件与图片优先直传" };
    case "connecting":
      return { phase: "connecting", label: "正在建立直连…", detail: "正在与目标电脑协商设备直连" };
    case "fallback":
      return {
        phase: "fallback",
        label: "直连暂不可用",
        detail: resourceState.detail
          ? `${resourceState.detail}（≤20 MiB 自动云中继，超限需确认）`
          : "≤20 MiB 自动云中继，超限需确认",
      };
    case "idle":
      return { phase: "idle", label: "空闲待命", detail: "上传文件或读取资源时自动尝试建立直连" };
  }
}

function useQueue(key: string, project?: string) {
  const capability = remoteBridge?.directFiles;
  let queue: DirectQueue | undefined;
  if (capability && remoteBridge && project && window.isSecureContext && (capability.relay === true || typeof RTCPeerConnection !== "undefined")) {
    let registry = queues.get(capability);
    if (!registry) {
      registry = new Map();
      const current = registry;
      queues.set(capability, current);
      remoteBridge.directSignal.addEventListener("abort", () => {
        current.forEach(entry => entry.clear());
        current.clear();
      }, { once: true });
    }
    queue = registry.get(key);
    if (!queue) {
      queue = new DirectQueue(remoteBridge.directRequest, remoteBridge.exchangeBlock, capability);
      registry.set(key, queue);
    }
  }
  const items = useSyncExternalStore(queue?.subscribe ?? subscribe, queue?.snapshot ?? snapshot);
  return { queue, items, nodeName: capability?.nodeName ?? "" };
}

export function useDirectFiles(scope: { viewId: string; projectPath?: string; sessionKey?: string }, onReady: (file: FileInput) => void) {
  const { queue, items, nodeName } = useQueue(JSON.stringify(["upload", scope.projectPath, scope.viewId, scope.sessionKey]), scope.projectPath);
  const resources = remoteBridge?.resources;
  const resourceState = useSyncExternalStore(
    resources?.subscribe ?? subscribe,
    resources?.snapshot ?? defaultLinkSnapshot,
  );
  const directStatus = useMemo(
    () => resolveDirectLinkStatus(resourceState, items),
    [resourceState, items],
  );
  const probeDirect = useCallback(() => {
    remoteBridge?.resources?.probe();
  }, []);
  useLayoutEffect(() => {
    for (const item of items) {
      const file = queue?.take(item.id);
      if (file) onReady(file);
    }
  }, [items, onReady, queue]);
  return {
    enabled: !!queue, nodeName, items, directStatus,
    probeDirect: resources ? probeDirect : undefined,
    add: (file: File) => { if (scope.projectPath) queue?.add(scope.projectPath, file); },
    confirmRelay: (id: string) => queue?.confirmRelay(id),
    pause: (id: string) => queue?.pause(id), resume: (id: string) => queue?.resume(id), cancel: (id: string) => queue?.cancel(id),
  };
}

export function useDirectDownload(path?: string, workspacePath?: string) {
  const { queue, items } = useQueue(JSON.stringify(["download", workspacePath, path]), path ? workspacePath : undefined);
  const item = items[0] ?? null;
  const enabled = !!queue && typeof navigator.storage?.getDirectory === "function" &&
    typeof FileSystemFileHandle !== "undefined" && "createWritable" in FileSystemFileHandle.prototype;
  return {
    enabled, item,
    start: () => { if (enabled && workspacePath && !queue?.snapshot().length) queue?.add(workspacePath, undefined, path); },
    pause: () => item && queue?.pause(item.id), resume: () => item && queue?.resume(item.id),
    cancel: () => item && queue?.cancel(item.id),
    confirmRelay: () => item && queue?.confirmRelay(item.id),
    save: () => {
      if (item) void queue?.save(item.id).catch(error => {
        if (error?.name !== "AbortError") toast("保存失败，请检查可用空间和共享权限");
      });
    },
  };
}
