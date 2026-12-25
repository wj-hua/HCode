// 子进程就绪标志只传枚举，不能将任意帧误认成已连接或把地址透传给网页。
import { expect, it } from "vitest";
import { readOpenFamily } from "../directPeer";

it("接受新旧就绪帧，拒绝非法地址族和非就绪帧", async () => {
  const read = (value: string) => readOpenFamily({ receive: async () => new TextEncoder().encode(value) });
  expect(await read("open:IPv6")).toBe("IPv6");
  expect(await read("open:IPv4")).toBe("IPv4");
  expect(await read("open")).toBeUndefined();
  await expect(read("open:192.0.2.1")).rejects.toThrow("直连尚未建立");
  await expect(read("closed")).rejects.toThrow("直连尚未建立");
});
