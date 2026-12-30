// 摘要边界与桌面通道暴露范围。
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from "electron";
import { expect, it, vi } from "vitest";
import { INVOKE_CHANNELS } from "../../shared/ipc.js";
import { checkRemoteInvoke } from "../remoteControl/policy.js";
import { registerInvestigationIpc } from "./ipc.js";
import { summarize } from "./protocol.js";

it("摘要最多 2000 个 UTF-16 单元，不切开代理对，空文本为 null", () => {
  expect(summarize(" \n")).toBeNull();
  expect(summarize("a".repeat(2001))).toHaveLength(2000);
  const cut = summarize("a".repeat(1999) + "😀");
  expect(cut).toBe("a".repeat(1999));
  expect(summarize("a".repeat(1998) + "😀")).toHaveLength(2000);
});

it("预加载只有授权管理通道，远程被拒，其他窗口与子 frame 不能调用", async () => {
  const names = ["investigation:status", "investigation:enable", "investigation:revoke"] as const;
  expect(INVOKE_CHANNELS.filter(name => name.startsWith("investigation:"))).toEqual(names);
  const handlers = new Map<string, Parameters<IpcMain["handle"]>[1]>();
  const ipc: Pick<IpcMain, "handle"> = { handle: (name, callback) => handlers.set(name, callback) };
  const status = { revision: "test", source: "codex" };
  const host = { status: vi.fn().mockReturnValue(status), revoke: vi.fn(),
    enable: vi.fn().mockResolvedValue({ ...status, socket: "/tmp/mock", token: "mock" }) };
  const url = "file:///app/index.html";
  const mainFrame = { url };
  const sender = { mainFrame };
  const window = { webContents: sender, isDestroyed: () => false } as unknown as BrowserWindow;
  registerInvestigationIpc(ipc, () => window, host, url);
  for (const name of names) {
    expect(checkRemoteInvoke({} as never, name, [])).toBe(false);
    const call = (event: unknown) => handlers.get(name)!(event as IpcMainInvokeEvent);
    expect(() => call({ sender: { mainFrame }, senderFrame: mainFrame })).toThrow();
    expect(() => call({ sender, senderFrame: { url } })).toThrow();
    const reply = await call({ sender, senderFrame: mainFrame });
    if (!name.endsWith(":revoke")) expect(reply).toEqual(status);
  }
  for (const method of Object.values(host)) expect(method).toHaveBeenCalledTimes(1);
});
