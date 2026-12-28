import { expect, it, vi } from "vitest";
import type { AgentKind, AgentQuota, QuotaResetCreditOutcome } from "../../shared/types.js";
import type { AgentProvider } from "../agents/types.js";
import { AgentRegistry } from "../agents/registry.js";
import { quotaUnavailable } from "../agents/quota.js";
import { QuotaService } from "../quotaService.js";

function codexSnapshot(usedPercent: number, availableCount: number): AgentQuota {
  return {
    agent: "codex",
    status: "ok",
    plan: "pro",
    groups: [{ windows: [{ kind: "5h", label: "5 小时", usedPercent }] }],
    resetCredits: { availableCount, credits: [], canRedeem: true },
    updatedAt: Date.now(),
  };
}

it("CLI 不可用时丢弃未过期的额度，恢复后重新查询", async () => {
  let installed = true;
  const getQuota = vi.fn(async () => quotaUnavailable("codex", "当前登录方式没有订阅额度"));
  const codex = {
    kind: "codex",
    getStatus: async () => ({ kind: "codex", found: installed }),
    getQuota,
  } satisfies Pick<AgentProvider, "kind" | "getStatus" | "getQuota">;
  const agents = new AgentRegistry({ codex } as unknown as Record<AgentKind, AgentProvider>);
  const service = new QuotaService(agents, vi.fn());

  expect(await service.list()).toMatchObject([{ agent: "codex", status: "unavailable" }]);
  expect(await service.list()).toHaveLength(1);
  expect(getQuota).toHaveBeenCalledTimes(1);

  installed = false;
  expect(await service.list()).toEqual([]);
  expect(await service.list(true)).toEqual([]);
  expect(getQuota).toHaveBeenCalledTimes(1);

  installed = true;
  expect(await service.list()).toHaveLength(1);
  expect(getQuota).toHaveBeenCalledTimes(2);
});

it("兑换重置卡后强制刷新额度并推送更新，且阻止并发重复扣卡", async () => {
  let resolveRedeem!: (value: QuotaResetCreditOutcome) => void;
  const redeemResetCredit = vi.fn(
    () =>
      new Promise<QuotaResetCreditOutcome>((resolve) => {
        resolveRedeem = resolve;
      }),
  );
  const getQuota = vi
    .fn<() => Promise<AgentQuota>>()
    .mockResolvedValueOnce(codexSnapshot(90, 2))
    .mockResolvedValueOnce(codexSnapshot(0, 1));
  const emit = vi.fn();

  const codex = {
    kind: "codex",
    getStatus: async () => ({ kind: "codex", found: true }),
    getQuota,
    redeemResetCredit,
  } satisfies Pick<AgentProvider, "kind" | "getStatus" | "getQuota" | "redeemResetCredit">;
  const claude = {
    kind: "claude",
    getStatus: async () => ({ kind: "claude", found: true }),
    getQuota: vi.fn(async () => quotaUnavailable("claude", "无额度")),
  } satisfies Pick<AgentProvider, "kind" | "getStatus" | "getQuota">;
  const agents = new AgentRegistry({ codex, claude } as unknown as Record<AgentKind, AgentProvider>);
  const service = new QuotaService(agents, emit);

  await service.list();
  expect(getQuota).toHaveBeenCalledTimes(1);

  const first = service.redeemResetCredit("codex", "credit-1");
  await expect(service.redeemResetCredit("codex", "credit-1")).rejects.toThrow("正在使用重置卡");
  await expect(service.redeemResetCredit("claude")).rejects.toThrow("暂不支持");

  resolveRedeem("reset");
  const result = await first;
  expect(redeemResetCredit).toHaveBeenCalledTimes(1);
  expect(redeemResetCredit).toHaveBeenCalledWith("credit-1");
  expect(getQuota).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject({
    agent: "codex",
    outcome: "reset",
    quota: {
      agent: "codex",
      status: "ok",
      resetCredits: { availableCount: 1 },
    },
  });
  expect(emit).toHaveBeenLastCalledWith(result.quota);
  service.dispose();
});

it("兑换后刷新失败时不覆盖已有缓存，并保留已返回的兑换结果", async () => {
  const initial = codexSnapshot(80, 1);
  const getQuota = vi
    .fn<() => Promise<AgentQuota>>()
    .mockResolvedValueOnce(initial)
    .mockRejectedValueOnce(new Error("网络超时"));
  const emit = vi.fn();
  const codex = {
    kind: "codex",
    getStatus: async () => ({ kind: "codex", found: true }),
    getQuota,
    redeemResetCredit: vi.fn(async (): Promise<QuotaResetCreditOutcome> => "reset"),
  } satisfies Pick<AgentProvider, "kind" | "getStatus" | "getQuota" | "redeemResetCredit">;
  const agents = new AgentRegistry({ codex } as unknown as Record<AgentKind, AgentProvider>);
  const service = new QuotaService(agents, emit);

  await service.list();
  const result = await service.redeemResetCredit("codex");
  expect(result).toEqual({
    agent: "codex",
    outcome: "reset",
    message: "已使用重置卡，Codex 额度已重置",
  });
  // 刷新失败不应把缓存覆盖成 error 状态
  expect(emit).toHaveBeenCalledTimes(1);
  expect(await service.list()).toEqual([initial]);
  service.dispose();
});

it("兑换前的轮询不能覆盖兑换后的额度快照", async () => {
  const before = codexSnapshot(90, 1);
  const after = codexSnapshot(0, 0);
  let finishPoll!: (quota: AgentQuota) => void;
  const getQuota = vi.fn<() => Promise<AgentQuota>>()
    .mockImplementationOnce(() => new Promise(resolve => { finishPoll = resolve; }))
    .mockResolvedValueOnce(after);
  const codex = {
    kind: "codex",
    getStatus: async () => ({ kind: "codex", found: true }),
    getQuota,
    redeemResetCredit: vi.fn(async (): Promise<QuotaResetCreditOutcome> => "reset"),
  } satisfies Pick<AgentProvider, "kind" | "getStatus" | "getQuota" | "redeemResetCredit">;
  const emit = vi.fn();
  const service = new QuotaService(new AgentRegistry({ codex } as unknown as Record<AgentKind, AgentProvider>), emit);
  const poll = service.list(true);
  await vi.waitFor(() => expect(getQuota).toHaveBeenCalledTimes(1));
  const redeem = service.redeemResetCredit("codex");
  await vi.waitFor(() => expect(codex.redeemResetCredit).toHaveBeenCalledTimes(1));
  finishPoll(before);
  await poll;
  expect((await redeem).quota).toEqual(after);
  expect(emit).toHaveBeenLastCalledWith(after);
  expect(await service.list()).toEqual([after]);
  service.dispose();
});
