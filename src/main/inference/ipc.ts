// 桌面授权入口不进入远程 handler 表。预加载即使被悬浮窗复用，也不能代替主窗口发起授权。
import type { BrowserWindow, IpcMain } from "electron";
import { desktopGuard } from "../util/desktopGuard.js";
import type { InferenceHost } from "./host.js";

export function registerInferenceIpc(
  ipc: Pick<IpcMain, "handle">,
  mainWindow: () => BrowserWindow | null,
  host: Pick<InferenceHost, "status" | "enable" | "revoke"> & { ready?(): Promise<void> },
  entry: string,
) {
  const requireDesktop = desktopGuard(mainWindow, entry, "仅主窗口可管理推理授权");
  ipc.handle("inference:status", event => {
    requireDesktop(event);
    return host.ready ? host.ready().then(() => host.status()) : host.status();
  });
  ipc.handle("inference:enable", (event, config) => {
    requireDesktop(event);
    // 设置页只展示启用状态，连接凭据留在主进程。
    return host.enable(config).then(({ token, socket, ...status }) => status);
  });
  ipc.handle("inference:revoke", event => {
    requireDesktop(event);
    host.revoke();
  });
}
