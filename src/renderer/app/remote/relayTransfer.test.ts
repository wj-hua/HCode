// 以网络通道为替身验证选路、授权和切换。断点、块长度及摘要仍执行真实逻辑。
import { afterEach, expect, it, vi } from "vitest";
import { AUTO_RELAY_LIMIT, DIRECT_BLOCK, DirectDisconnected, packBlock } from "../../../shared/directTransfer.js";
import { openDirect, type TransferOptions } from "./directChannel";
import { RelayConfirmationRequired, transferWithFallback } from "./relayTransfer";

vi.mock("./directChannel", () => ({ openDirect: vi.fn() }));
const connect = vi.mocked(openDirect);
afterEach(() => { vi.resetAllMocks(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function file(size: number) {
  const routes: string[] = [];
  const controller = new AbortController();
  const request = vi.fn(async () => ({ relayId: "relay", offset: 0 }));
  const exchange = vi.fn(async ({ offset }: { offset: number }) =>
    packBlock(new Uint8Array(Math.min(DIRECT_BLOCK, size - offset))));
  const write = vi.fn(async (_offset: number, _bytes: Uint8Array) => {});
  const options = {
    permit: { id: "file", name: "source", size, relay: true as const },
    controller, signal: controller.signal, request, exchange, routes, offset: 0, write,
    preferRelay: false, confirmed: false, route: (value: string) => { routes.push(value); },
    progress: vi.fn(),
  };
  return options;
}

it("20 MiB 恰好自动回退，按块确认下载", async () => {
  const options = file(AUTO_RELAY_LIMIT);
  connect.mockRejectedValue(new DirectDisconnected());
  await transferWithFallback(options);
  expect(options.routes).toEqual(["relay"]);
  expect(options.write).toHaveBeenCalledTimes(AUTO_RELAY_LIMIT / DIRECT_BLOCK);
  expect(options.progress).toHaveBeenLastCalledWith(AUTO_RELAY_LIMIT);
});

it("超过上限 1 字节不申请中继或传文件，用户确认后才直接启用", async () => {
  const options = file(AUTO_RELAY_LIMIT + 1);
  connect.mockRejectedValue(new DirectDisconnected());
  await expect(transferWithFallback(options)).rejects.toBeInstanceOf(RelayConfirmationRequired);
  expect(options.request).not.toHaveBeenCalled();
  expect(options.exchange).not.toHaveBeenCalled();
  await transferWithFallback({ ...options, confirmed: true, preferRelay: true });
  expect(connect).toHaveBeenCalledTimes(1);
  expect(options.request).toHaveBeenCalledWith(expect.objectContaining({ confirmed: true }), options.signal);
  expect(options.write).toHaveBeenLastCalledWith(AUTO_RELAY_LIMIT, new Uint8Array(1));
});

it("直连中断先从已写入断点重连，重连成功不使用中继", async () => {
  const options = file(DIRECT_BLOCK + 1);
  const next = vi.fn(async () => undefined);
  connect.mockImplementationOnce(async (attempt: TransferOptions) => ({
    close: vi.fn(), run: async () => {
      await attempt.write!(0, new Uint8Array(DIRECT_BLOCK));
      throw new DirectDisconnected();
    },
  })).mockResolvedValueOnce({ close: vi.fn(), run: next });
  await transferWithFallback(options);
  expect(next).toHaveBeenCalledWith(DIRECT_BLOCK);
  expect(options.exchange).not.toHaveBeenCalled();
});

it("中继切回直连只在已校验块之后，后台探测不拦截当前块", async () => {
  vi.stubGlobal("RTCPeerConnection", class {});
  const options = file(3 * DIRECT_BLOCK);
  const clock = vi.spyOn(Date, "now").mockReturnValue(0);
  options.write.mockImplementation(async () => { clock.mockReturnValue(16_000); });
  const run = vi.fn(async () => undefined);
  connect.mockRejectedValueOnce(new DirectDisconnected()).mockResolvedValueOnce({ close: vi.fn(), run });
  await transferWithFallback(options);
  expect(options.routes).toEqual(["relay", "direct"]);
  expect(run).toHaveBeenCalledWith(2 * DIRECT_BLOCK);
  expect(options.exchange).toHaveBeenCalledTimes(2);
});

it("未授权、校验失败、主动取消、旧许可均不回退", async () => {
  for (const reason of ["授权已过期", "分块校验失败"]) {
    const options = file(1);
    connect.mockRejectedValueOnce(new Error(reason));
    await expect(transferWithFallback(options)).rejects.toThrow(reason);
    expect(options.request).not.toHaveBeenCalled();
  }
  const old = file(1);
  connect.mockRejectedValue(new DirectDisconnected());
  await expect(transferWithFallback({ ...old, permit: { ...old.permit, relay: undefined } })).rejects.toThrow(DirectDisconnected);
  old.controller.abort();
  await expect(transferWithFallback(old)).rejects.toThrow();
  expect(old.request).not.toHaveBeenCalled();
});
