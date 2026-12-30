// 本机授权入口的来源校验。悬浮窗共用预加载脚本，也不能代替主窗口发起授权。
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";

/** 同时核对窗口、顶层 frame 与实际入口 URL；不接受同源的其他页面或路径前缀。 */
export function desktopGuard(mainWindow: () => BrowserWindow | null, entry: string, message: string) {
  const expected = new URL(entry).href;
  return (event: IpcMainInvokeEvent) => {
    const window = mainWindow();
    const frame = event.senderFrame;
    if (!window || window.isDestroyed() || event.sender !== window.webContents ||
        !frame || frame !== event.sender.mainFrame || frame.url !== expected) {
      throw new Error(message);
    }
  };
}
