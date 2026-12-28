// 各来源的订阅额度：主进程缓存并推送更新，这里只保存最新一份并转发重置卡兑换请求。
import { create } from "zustand";
import type { AgentQuota, QuotaResetCreditRedeemResult, QuotaSource } from "@hcode/shared/types";
import { QUOTA_SOURCES } from "@hcode/shared/agents";
import { hcode } from "../bridge";

interface QuotaState {
  quotas: Partial<Record<QuotaSource, AgentQuota>>;
  loading: boolean;
  redeeming: Partial<Record<QuotaSource, boolean>>;
  load(force?: boolean): Promise<void>;
  /** 消耗一张重置卡并同步返回的最新额度；失败时原样抛出错误供界面展示。 */
  redeemResetCredit(agent: QuotaSource, creditId?: string): Promise<QuotaResetCreditRedeemResult>;
}

export const useQuotaStore = create<QuotaState>((set, get) => ({
  quotas: {},
  loading: false,
  redeeming: {},
  async load(force = false) {
    if (get().loading) return;
    const before = get().quotas;
    set({ loading: true });
    try {
      const list = await hcode.invoke("quota:list", force);
      // 列表要等所有来源完成，不能覆盖等待期间已推送或兑换返回的新快照。
      const quotas = Object.fromEntries(list.map((quota) => [quota.agent, quota]));
      for (const agent of QUOTA_SOURCES) {
        const current = get().quotas[agent];
        if (current && current !== before[agent] && current.updatedAt >= (quotas[agent]?.updatedAt ?? 0)) {
          quotas[agent] = current;
        }
      }
      set({ quotas });
    } catch {
      // 保留上一次的数据
    } finally {
      set({ loading: false });
    }
  },
  async redeemResetCredit(agent, creditId) {
    if (get().redeeming[agent]) {
      throw new Error("正在使用重置卡，请勿重复操作");
    }
    set((state) => ({ redeeming: { ...state.redeeming, [agent]: true } }));
    try {
      const result = await hcode.invoke("quota:redeemResetCredit", agent, creditId);
      if (result.quota) {
        const nextQuota = result.quota;
        set((state) => ({ quotas: { ...state.quotas, [nextQuota.agent]: nextQuota } }));
      }
      return result;
    } finally {
      set((state) => ({ redeeming: { ...state.redeeming, [agent]: false } }));
    }
  },
}));

hcode.on("quota:updated", (quota) => {
  useQuotaStore.setState((state) => ({ quotas: { ...state.quotas, [quota.agent]: quota } }));
});

/** 按固定顺序排列。 */
export function orderedQuotas(quotas: Partial<Record<QuotaSource, AgentQuota>>): AgentQuota[] {
  return QUOTA_SOURCES.map((kind) => quotas[kind]).filter((quota): quota is AgentQuota => quota !== undefined);
}
