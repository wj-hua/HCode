// 隔离测试本机 IPC 信任边界，不加载 Electron 窗口或用户配置。
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from "electron";
import { expect, it, vi } from "vitest";
import { INVOKE_CHANNELS } from "../../shared/ipc.js";
import { checkRemoteInvoke } from "../remoteControl/policy.js";
import { registerInferenceIpc } from "./ipc.js";

it("仅主窗口受信顶层页面可管理授权，预加载和远程均无推理执行入口", async () => {
  const handlers = new Map<string, Parameters<IpcMain["handle"]>[1]>();
  const ipc: Pick<IpcMain, "handle"> = { handle: (name, callback) => handlers.set(name, callback) };
  const status = { revision: "test", source: "codex" };
  const host = { status: vi.fn().mockReturnValue(status), revoke: vi.fn(),
    enable: vi.fn().mockResolvedValue({ ...status, socket: "/tmp/mock", token: "mock" }) };
  const url = "file:///app/index.html";
  const mainFrame = { url };
  const sender = { mainFrame };
  const window = { webContents: sender, isDestroyed: () => false };
  registerInferenceIpc(ipc, () => window as unknown as BrowserWindow, host, url);
  expect(INVOKE_CHANNELS.filter(name => name.startsWith("inference:"))).toEqual([
    "inference:status", "inference:enable", "inference:revoke",
  ]);
  for (const name of ["inference:status", "inference:enable", "inference:revoke"]) {
    expect(checkRemoteInvoke({} as never, name, [])).toBe(false);
    const handler = (event: unknown) => handlers.get(name)!(event as IpcMainInvokeEvent);
    expect(() => handler({ sender: { mainFrame }, senderFrame: mainFrame })).toThrow();
    expect(() => handler({ sender, senderFrame: { url } })).toThrow();
    mainFrame.url = url + ".evil";
    expect(() => handler({ sender, senderFrame: mainFrame })).toThrow();
    mainFrame.url = url;
    const reply = await handler({ sender, senderFrame: mainFrame });
    if (!name.endsWith(":revoke")) expect(reply).toEqual(status);
  }
  for (const method of Object.values(host)) expect(method).toHaveBeenCalledTimes(1);
});
