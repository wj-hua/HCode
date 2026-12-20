// 仅已认证的云远程页面暴露直传。队列按本次登录、项目和草稿区分，切换视图不串附件。
import { useLayoutEffect, useSyncExternalStore } from "react";
import type { FileInput } from "@hcode/shared/types";
import { toast } from "@/components/ui/toast.js";
import { remoteBridge } from "../bridge";
import { DirectQueue, type DirectItem } from "./directJobs";
export type { DirectItem } from "./directJobs";

const queues = new WeakMap<object, Map<string, DirectQueue>>();
const empty: DirectItem[] = [];
const snapshot = () => empty;
const subscribe = () => () => {};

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
      queue = new DirectQueue(remoteBridge.directRequest, remoteBridge.exchangeBlock);
      registry.set(key, queue);
    }
  }
  const items = useSyncExternalStore(queue?.subscribe ?? subscribe, queue?.snapshot ?? snapshot);
  return { queue, items, nodeName: capability?.nodeName ?? "" };
}

export function useDirectFiles(scope: { viewId: string; projectPath?: string; sessionKey?: string }, onReady: (file: FileInput) => void) {
  const { queue, items, nodeName } = useQueue(JSON.stringify(["upload", scope.projectPath, scope.viewId, scope.sessionKey]), scope.projectPath);
  useLayoutEffect(() => {
    for (const item of items) {
      const file = queue?.take(item.id);
      if (file) onReady(file);
    }
  }, [items, onReady, queue]);
  return {
    enabled: !!queue, nodeName, items,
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
