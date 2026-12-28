// 验证 CodexAgent 读取重置卡详情与兑换重置卡的 app-server 协议契约，不触发真实线上扣卡。
import { describe, expect, it, vi } from "vitest";
import { CodexAgent } from "../codexAgent.js";

function createAgent(call: ReturnType<typeof vi.fn>) {
  const agent = new CodexAgent(
    {
      rows: () => {},
      state: () => {},
      commands: () => {},
      permission: () => {},
      permissionResolved: () => {},
      indexChanged: () => {},
      quotaStale: () => {},
    },
    () => ({}),
    () => "",
    "test",
  );
  vi.spyOn(agent, "getStatus").mockResolvedValue({ kind: "codex", found: true, version: "0.179.0" });
  // 替换私有 app-server 客户端的 call 方法，仅拦截协议层而不启动真实子进程
  (agent as unknown as { client: { call: typeof call } }).client.call = call;
  return agent;
}

describe("CodexAgent reset credits", () => {
  it("getQuota 请求完整重置卡详情并正确解析", async () => {
    const call = vi.fn(async (method: string, _params?: unknown) => {
      if (method === "account/read") return { account: { type: "chatgpt" } };
      if (method === "account/rateLimits/read") {
        return {
          rateLimits: {
            limitId: "codex",
            primary: { usedPercent: 75, windowDurationMins: 300, resetsAt: 1798618656 },
            planType: "pro",
          },
          rateLimitResetCredits: {
            availableCount: 1,
            credits: [
              {
                id: "rc_123",
                resetType: "codexRateLimits",
                status: "available",
                grantedAt: 1798000000,
                expiresAt: 1799000000,
                title: "Codex 重置卡",
                description: null,
              },
            ],
          },
        };
      }
      throw new Error(`unexpected method: ${method}`);
    });
    const agent = createAgent(call);
    try {
      const quota = await agent.getQuota();
      expect(call).toHaveBeenCalledWith("account/rateLimits/read", { excludeResetCreditDetails: false });
      expect(quota.status).toBe("ok");
      expect(quota.resetCredits).toEqual({
        availableCount: 1,
        canRedeem: true,
        credits: [
          {
            id: "rc_123",
            status: "available",
            grantedAt: 1798000000_000,
            expiresAt: 1799000000_000,
            title: "Codex 重置卡",
          },
        ],
      });
    } finally {
      agent.dispose();
    }
  });

  it("redeemResetCredit 生成独立 UUID idempotencyKey 并按需透传 creditId", async () => {
    const call = vi.fn(async (method: string, _params?: unknown) => {
      if (method === "account/read") return { account: { type: "chatgpt" } };
      if (method === "account/rateLimitResetCredit/consume") return { outcome: "reset" };
      throw new Error(`unexpected method: ${method}`);
    });
    const agent = createAgent(call);
    try {
      expect(await agent.redeemResetCredit(" rc_123 ")).toBe("reset");
      expect(await agent.redeemResetCredit()).toBe("reset");

      const consumeCalls = call.mock.calls.filter(([method]) => method === "account/rateLimitResetCredit/consume");
      expect(consumeCalls).toHaveLength(2);
      const firstParams = consumeCalls[0]![1] as Record<string, unknown>;
      const secondParams = consumeCalls[1]![1] as Record<string, unknown>;
      expect(firstParams.creditId).toBe("rc_123");
      expect(secondParams).not.toHaveProperty("creditId");
      expect(typeof firstParams.idempotencyKey).toBe("string");
      expect(typeof secondParams.idempotencyKey).toBe("string");
      expect(firstParams.idempotencyKey).not.toBe(secondParams.idempotencyKey);
    } finally {
      agent.dispose();
    }
  });

  it("非 ChatGPT 账号或未登录时拒绝使用重置卡", async () => {
    const call = vi.fn(async () => ({ account: { type: "apiKey" } }));
    const agent = createAgent(call);
    try {
      await expect(agent.redeemResetCredit("rc_123")).rejects.toThrow("不支持使用重置卡");
      expect(call).not.toHaveBeenCalledWith("account/rateLimitResetCredit/consume", expect.anything());
    } finally {
      agent.dispose();
    }
  });
});
