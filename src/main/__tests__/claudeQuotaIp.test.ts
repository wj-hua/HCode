// 仅模拟公网探测与 CLI，验证自动刷新、手动刷新及后台延迟刷新三条入口。
import { afterEach, expect, it, vi } from "vitest";
import { ClaudeQuotaIp, parseIpLeakResponse, validateAllowedIp } from "../claudeQuotaIp.js";
import { AgentRegistry } from "../agents/registry.js";
import { QuotaService } from "../quotaService.js";
import type { AgentKind, AgentQuota } from "../../shared/types.js";
import type { AgentProvider } from "../agents/types.js";

afterEach(() => vi.useRealTimers());

const allowed = "192.0.2.1";
it("只接受 IPLeak 返回的有效 ip 字段，支持等价 IPv6", () => {
  expect(parseIpLeakResponse(JSON.stringify({ ip: allowed, country_code: "US" }))).toBe(allowed);
  expect(parseIpLeakResponse('{"ip":"2001:0DB8:0::1"}')).toBe("2001:db8::1");
  for (const body of ["", "<html>blocked</html>", "null", "[]", "{}", '{"ip":null}', '{"ip":""}', '{"ip":42}', '{"ip":"invalid"}', '{"ip":"::1%lo0"}']) {
    expect(() => parseIpLeakResponse(body)).toThrow(/IPLeak/);
  }
  for (const value of [" ", "example.org", "::1%lo0", "10.0.0.0/8", null, 0]) expect(() => validateAllowedIp(value)).toThrow();
});

function setup(ip = allowed) {
  const probe = vi.fn(async () => allowed);
  const policy = new ClaudeQuotaIp(() => ip, probe);
  const provider = (kind: AgentKind) => ({
    kind,
    getStatus: async () => ({ kind, found: true }),
    getQuota: vi.fn(async (): Promise<AgentQuota> => ({ agent: kind, status: "ok", groups: [], updatedAt: Date.now() })),
  });
  const claude = provider("claude");
  const codex = provider("codex");
  const registry = new AgentRegistry({ claude, codex } as unknown as Record<AgentKind, AgentProvider>);
  const emit = vi.fn();
  const service = new QuotaService(registry, emit, policy);
  return { service, claude, codex, probe, emit, setIp: (value: string) => { ip = value; } };
}

it("未设置时不额外联网，缓存有效时不检测，手动刷新不要求匹配", async () => {
  const { service, probe, claude, setIp } = setup("");
  await service.list();
  setIp("192.0.2.2");
  await service.list();
  await service.list(true);
  expect(claude.getQuota).toHaveBeenCalledTimes(2);
  expect(probe).not.toHaveBeenCalled();
});

it("不匹配、检测失败时跳过 Claude，不影响其他来源，匹配后恢复", async () => {
  const { service, probe, claude, codex } = setup();
  probe.mockResolvedValueOnce("192.0.2.2").mockRejectedValueOnce(new Error("timeout"));
  expect((await service.list())[0]?.autoRefreshPaused).toMatch(/不匹配/);
  expect((await service.list())[0]?.autoRefreshPaused).toMatch(/失败/);
  expect(claude.getQuota).not.toHaveBeenCalled();
  expect(codex.getQuota).toHaveBeenCalledTimes(1);
  expect((await service.list())[0]?.status).toBe("ok");
  expect(claude.getQuota).toHaveBeenCalledTimes(1);
});

it("回合结束后的延迟刷新同样受限，保留上次额度及真实更新时间", async () => {
  vi.useFakeTimers();
  const { service, claude, emit, probe } = setup();
  const last = (await service.list())[0]!;
  probe.mockResolvedValueOnce("192.0.2.2");
  service.markStale("claude");
  await vi.advanceTimersByTimeAsync(5_000);
  expect(claude.getQuota).toHaveBeenCalledTimes(1);
  expect(emit).toHaveBeenLastCalledWith({ ...last, autoRefreshPaused: expect.stringMatching(/不匹配/) });
  await vi.advanceTimersByTimeAsync(300_000);
  expect((await service.list())[0]?.autoRefreshPaused).toBeUndefined();
  expect(claude.getQuota).toHaveBeenCalledTimes(2);
});

it("并发轮询合并，检测中变更 IP 时旧结果不得放行", async () => {
  const { service, probe, setIp, claude } = setup();
  probe.mockImplementationOnce(async () => { setIp("192.0.2.2"); return allowed; });
  await Promise.all([service.list(), service.list()]);
  expect(probe).toHaveBeenCalledTimes(1);
  expect(claude.getQuota).not.toHaveBeenCalled();
});

it("并发手动刷新不被暂停的自动查询吞掉，也不重复启动 CLI", async () => {
  const { service, probe, claude } = setup("192.0.2.3");
  const [automatic, first, second] = await Promise.all([service.list(), service.list(true), service.list(true)]);
  expect(automatic[0]?.autoRefreshPaused).toMatch(/不匹配/);
  expect(first[0]?.status).toBe("ok");
  expect(first).toEqual(second);
  expect(probe).toHaveBeenCalledTimes(1);
  expect(claude.getQuota).toHaveBeenCalledTimes(1);
});
