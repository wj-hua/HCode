// 排查授权的桌面入口。不进入远程 handler 表，预加载也没有发送或查询回执的通道。
import type { BrowserWindow, IpcMain } from "electron";
import { desktopGuard } from "../util/desktopGuard.js";
import type { InvestigationHost } from "./host.js";

export function registerInvestigationIpc(
  ipc: Pick<IpcMain, "handle">,
  mainWindow: () => BrowserWindow | null,
  host: Pick<InvestigationHost, "status" | "enable" | "revoke">,
  entry: string,
) {
  const requireDesktop = desktopGuard(mainWindow, entry, "仅主窗口可管理排查授权");
  ipc.handle("investigation:status", event => {
    requireDesktop(event);
    return host.status();
  });
  ipc.handle("investigation:enable", (event, config) => {
    requireDesktop(event);
    return host.enable(config);
  });
  ipc.handle("investigation:revoke", event => {
    requireDesktop(event);
    host.revoke();
  });
}
