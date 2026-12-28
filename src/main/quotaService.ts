// 订阅额度面板的数据源：缓存各来源的额度，过期或被标记变化后重新读取，并推给渲染进程；同时编排重置卡兑换。
import type {
  AgentQuota,
  QuotaResetCreditOutcome,
  QuotaResetCreditRedeemResult,
  QuotaSource,
} from "../shared/types.js";
import type { AgentRegistry } from "./agents/registry.js";
import type { ClaudeQuotaIp } from "./claudeQuotaIp.js";
import { quotaError, resetCreditOutcomeMessage } from "./agents/quota.js";

/** 缓存有效期：面板打开、窗口聚焦时超过这个时间才重新读取。 */
const MAX_AGE_MS = 3 * 60 * 1000;
/** 一轮对话结束后稍等再读，合并短时间内的多次变化。 */
const STALE_DELAY_MS = 5_000;

type RefreshMode = "auto" | "manual" | "afterRedeem";

interface QuotaProvider {
  kind: QuotaSource;
  /** false 表示没安装 CLI，不显示这一项。 */
  available(): Promise<boolean>;
  getQuota(): Promise<AgentQuota>;
  redeemResetCredit?(creditId?: string): Promise<QuotaResetCreditOutcome>;
}

export class QuotaService {
  private readonly providers: QuotaProvider[];
  private readonly cache = new Map<QuotaSource, AgentQuota>();
  private readonly inflight = new Map<QuotaSource, Promise<AgentQuota | null>>();
  private readonly redeeming = new Set<QuotaSource>();
  private readonly staleTimers = new Map<QuotaSource, ReturnType<typeof setTimeout>>();

  constructor(
    agents: AgentRegistry,
    private readonly emit: (quota: AgentQuota) => void,
    private readonly claudeQuotaIp?: ClaudeQuotaIp,
  ) {
    this.providers = agents.all().flatMap((provider): QuotaProvider[] =>
      provider.getQuota
        ? [
            {
              kind: provider.kind,
              available: async () => (await provider.getStatus()).found,
              getQuota: () => provider.getQuota!(),
              ...(provider.redeemResetCredit
                ? { redeemResetCredit: (creditId?: string) => provider.redeemResetCredit!(creditId) }
                : {}),
            },
          ]
        : [],
    );
  }

  /** 可用来源的额度；force 时忽略缓存。某个来源失败不影响其他。 */
  async list(force = false): Promise<AgentQuota[]> {
    const results = await Promise.all(this.providers.map(async (provider) => {
      const cached = this.cache.get(provider.kind);
      if (!force && cached && Date.now() - cached.updatedAt < MAX_AGE_MS) {
        if (await provider.available()) return cached;
        this.cache.delete(provider.kind);
        return null;
      }
      return this.fetch(provider, force ? "manual" : "auto");
    }));
    return results.filter((quota): quota is AgentQuota => quota !== null);
  }

  /**
   * 消耗一张重置卡并立即刷新最新额度。
   * 按来源加锁防止连点重复扣卡。失败时仅重查额度，不重试兑换。
   */
  async redeemResetCredit(kind: QuotaSource, creditId?: string): Promise<QuotaResetCreditRedeemResult> {
    const provider = this.providers.find((item) => item.kind === kind);
    if (!provider?.redeemResetCredit) {
      throw new Error("当前来源暂不支持使用重置卡");
    }
    if (this.redeeming.has(kind)) {
      throw new Error("正在使用重置卡，请勿重复操作");
    }
    // 在首个 await 前同步加锁，避免连点在 available() 检查期间并发穿透。
    this.redeeming.add(kind);
    try {
      if (!(await provider.available())) {
        this.cache.delete(kind);
        throw new Error("未找到对应 CLI 命令");
      }
      const outcome = await provider.redeemResetCredit(creditId);
      const timer = this.staleTimers.get(kind);
      if (timer) {
        clearTimeout(timer);
        this.staleTimers.delete(kind);
      }
      // 兑换结果已经确定，后续查询即使失败也不能让用户误以为需要再次兑换。
      const refreshed = await this.fetch(provider, "afterRedeem").catch((error: unknown) => quotaError(kind, error));
      if (!refreshed || refreshed.status === "error") {
        this.markStale(kind);
      }
      return {
        agent: kind,
        outcome,
        message: resetCreditOutcomeMessage(outcome),
        ...(refreshed && refreshed.status !== "error" ? { quota: refreshed } : {}),
      };
    } finally {
      this.redeeming.delete(kind);
    }
  }

  markStale(kind: QuotaSource) {
    const provider = this.providers.find((item) => item.kind === kind);
    if (!provider) return;
    const timer = this.staleTimers.get(kind);
    if (timer) clearTimeout(timer);
    this.staleTimers.set(
      kind,
      setTimeout(() => {
        this.staleTimers.delete(kind);
        void this.fetch(provider);
      }, STALE_DELAY_MS),
    );
  }

  /** 合并并发查询。其他窗口的手动刷新不能被一次跳过的轮询吞掉。 */
  private async fetch(provider: QuotaProvider, mode: RefreshMode = "auto"): Promise<AgentQuota | null> {
    const kind = provider.kind;
    const pending = this.inflight.get(kind);
    if (pending) {
      const result = await pending;
      // 先等旧查询落盘再查兑换结果，避免旧余额晚到覆盖新余额。
      if (mode === "afterRedeem" || (mode === "manual" && result?.autoRefreshPaused)) {
        return this.fetch(provider, mode);
      }
      return result;
    }
    const request = this.readQuota(provider, mode);
    this.inflight.set(kind, request);
    try {
      return await request;
    } finally {
      this.inflight.delete(kind);
    }
  }

  /** 只在 Claude 自动查询前探测，缓存读取、手动刷新及其他 CLI 均不增加网络请求。 */
  private async readQuota(provider: QuotaProvider, mode: RefreshMode): Promise<AgentQuota | null> {
    const kind = provider.kind;
    if (!(await provider.available())) {
      this.cache.delete(kind);
      return null;
    }
    if (kind === "claude" && mode === "auto" && this.claudeQuotaIp) {
      const reason = await this.claudeQuotaIp.pauseReason();
      if (reason) return this.pauseClaude(reason);
    }
    const quota = await provider.getQuota().catch((error: unknown) => quotaError(kind, error));
    if (mode === "afterRedeem" && quota.status === "error" && this.cache.has(kind)) return quota;
    this.cache.set(kind, quota);
    this.emit(quota);
    return quota;
  }

  /** 跳过不算更新。旧数据保持原时间，没有历史时不缓存，下一轮可立即恢复。 */
  private pauseClaude(reason: string): AgentQuota {
    const cached = this.cache.get("claude");
    const previous: AgentQuota = cached ?? { agent: "claude", status: "unavailable", groups: [], updatedAt: 0 };
    const paused = { ...previous, autoRefreshPaused: reason };
    if (cached) this.cache.set("claude", paused);
    this.emit(paused);
    return paused;
  }

  dispose() {
    for (const timer of this.staleTimers.values()) clearTimeout(timer);
    this.staleTimers.clear();
  }
}
