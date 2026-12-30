// 排查授权的桌面入口。不进入远程 handler 表，预加载也没有发送或查询回执的通道。
import type { BrowserWindow, IpcMain } from "electron";
import { desktopGuard } from "../util/desktopGuard.js";
import type { InvestigationHost } from "./host.js";

export function registerInvestigationIpc(
  ipc: Pick<IpcMain, "handle">,
  mainWindow: () => BrowserWindow | null,
  host: Pick<InvestigationHost, "status" | "enable" | "revoke"> & { ready?(): Promise<void> },
  entry: string,
) {
  const requireDesktop = desktopGuard(mainWindow, entry, "仅主窗口可管理排查授权");
  ipc.handle("investigation:status", event => {
    requireDesktop(event);
    return host.ready ? host.ready().then(() => host.status()) : host.status();
  });
  ipc.handle("investigation:enable", (event, config) => {
    requireDesktop(event);
    // 设置页只展示启用状态，连接凭据留在主进程。
    return host.enable(config).then(({ token, socket, ...status }) => status);
  });
  ipc.handle("investigation:revoke", event => {
    requireDesktop(event);
    host.revoke();
  });
}
