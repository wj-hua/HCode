// 覆盖直连状态聚合逻辑：传输队列实时路由优先于空闲资源通道状态。
import { describe, expect, it } from "vitest";
import { resolveDirectLinkStatus, type DirectItem } from "./useDirectFiles";

function item(patch: Partial<DirectItem>): DirectItem {
  return { id: "1", name: "demo.zip", size: 1024, transferred: 512, phase: "transferring", ...patch };
}

describe("resolveDirectLinkStatus", () => {
  it("传输中按当前实际通道优先汇报直连、等待确认或云中继", () => {
    expect(resolveDirectLinkStatus({ phase: "idle" }, [item({ route: "direct", phase: "transferring" })], true))
      .toMatchObject({ phase: "connected", label: "直连传输中" });
    expect(resolveDirectLinkStatus({ phase: "connected" }, [item({ phase: "confirmRelay" })], true))
      .toMatchObject({ phase: "fallback", label: "直连暂不可用" });
    expect(resolveDirectLinkStatus({ phase: "connected" }, [item({ route: "relay", phase: "transferring" })], true))
      .toMatchObject({ phase: "fallback", label: "当前走云中继" });
    expect(resolveDirectLinkStatus({ phase: "idle" }, [item({ phase: "connecting" })], true))
      .toMatchObject({ phase: "connecting", label: "正在建立直连…" });
  });

  it("无进行中传输时映射资源通道实时状态与浏览器能力", () => {
    const detail = "86 ms · 候选（本端/主机）IPv6 1/3，IPv4 0/1";
    expect(resolveDirectLinkStatus({ phase: "connected", detail }, [], true).detail).toBe(detail);
    expect(resolveDirectLinkStatus({ phase: "connected" }, [], true))
      .toMatchObject({ phase: "connected", label: "直连已就绪" });
    expect(resolveDirectLinkStatus({ phase: "connecting" }, [], true))
      .toMatchObject({ phase: "connecting", label: "正在建立直连…" });
    expect(resolveDirectLinkStatus({ phase: "idle" }, [], true))
      .toMatchObject({ phase: "idle", label: "空闲待命" });
    expect(resolveDirectLinkStatus({ phase: "fallback", detail: "直连超时" }, [], true))
      .toMatchObject({ phase: "fallback", label: "直连暂不可用", detail: "直连超时（≤20 MiB 自动云中继，超限需确认）" });
    expect(resolveDirectLinkStatus({ phase: "idle" }, [], false))
      .toMatchObject({ phase: "unsupported", label: "不支持直连" });
  });
});

it("已选地址族只属于自身通道，文件传输和云中继不沿用资源地址族", () => {
  const state = { phase: "connected", family: "IPv6" } as const;
  expect(resolveDirectLinkStatus(state, [], true).label).toBe("IPv6 直连已就绪");
  expect(resolveDirectLinkStatus(state, [item({ route: "direct", family: "IPv4" })], true).label).toBe("IPv4 直连传输中");
  expect(resolveDirectLinkStatus(state, [item({ route: "relay" })], true).label).toBe("当前走云中继");
});
