// 同账号程序可以发起排查。每次准备写入前还需桌面本人确认本次目录与请求，原生审批照常处理。
import { dialog, type BrowserWindow } from "electron";

/** 关闭窗口或取消均拒绝，外部文本只出现在带边界的详情区。 */
export async function approveRepair(window: BrowserWindow | null, projectPath: string, text: string, signal: AbortSignal) {
  if (!window || window.isDestroyed() || signal.aborted) return false;
  const target = JSON.stringify(projectPath).replace(/[\u202a-\u202e\u2066-\u2069]/gu, char => "\\u" + char.charCodeAt(0).toString(16));
  const result = await dialog.showMessageBox(window, {
    signal, type: "warning", title: "HCode CLI", message: "允许这一次修复任务写入项目？",
    detail: "项目目录 " + target + "\n\n请求来自同一系统账号的本机程序。请核对目录和以下外部请求，工具审批仍会单独处理。\n\n" + text,
    buttons: ["拒绝", "允许本次修复"], defaultId: 0, cancelId: 0, noLink: true,
  });
  return result.response === 1 && !signal.aborted && !window.isDestroyed();
}
