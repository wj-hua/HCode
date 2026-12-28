// 模拟 Electron 的跨窗口额度请求，不访问真实账号。
import { expect, it, vi } from "vitest";
import type { AgentQuota } from "@hcode/shared/types";
import { useQuotaStore } from "./quotaStore";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("../bridge", () => ({ hcode: { invoke, on: vi.fn() } }));

it("多来源列表延迟返回时保留刚兑换的额度，同时加载其他来源", async () => {
  const before: AgentQuota = { agent: "codex", status: "ok", groups: [], updatedAt: 1 };
  const after = { ...before, updatedAt: 2 };
  const other: AgentQuota = { ...before, agent: "claude" };
  let finish!: (result: AgentQuota[]) => void;
  invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ agent: "codex", outcome: "reset", quota: after });
  const pending = useQuotaStore.getState().load(true);
  await useQuotaStore.getState().redeemResetCredit("codex", "credit-1");
  finish([before, other]);
  await pending;
  expect(useQuotaStore.getState().quotas).toEqual({ codex: after, claude: other });
});
