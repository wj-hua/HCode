// 受控 DNS 和 HTTPS 替身覆盖默认服务的地址选择，不连接真实公网。
import { afterEach, expect, it, vi } from "vitest";
import { lookup } from "node:dns/promises";
import { DIRECT_STUN } from "../../../shared/directTransfer.js";
import { DirectStunResolver } from "../directStun.js";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));
afterEach(() => { vi.resetAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const name = "stun.cloudflare.com";
const ipv4 = "162.159.207.0";
const ipv6 = "2606:4700:49::";
const endpoints = { stun: "stun:" + ipv4 + ":3478", stun6: "stun:[" + ipv6 + "]:3478" };

function fixture(address = "198.18.1.1", ipv4Answer = ipv4, ipv6Answer = ipv6) {
  vi.mocked(lookup).mockResolvedValue({ address, family: 4 });
  const request = vi.fn(async (url: string) => {
    const type = new URL(url).searchParams.get("type") === "A" ? 1 : 28;
    return Response.json({ Status: 0, TC: false, Question: [{ name, type }],
      Answer: [{ name, type, TTL: 45, data: type === 1 ? ipv4Answer : ipv6Answer }] });
  });
  vi.stubGlobal("fetch", request);
  return { request, resolver: new DirectStunResolver() };
}

it("默认服务命中虚拟地址时并行获取双栈，重复登录合并查询且遵守 TTL", async () => {
  vi.useFakeTimers();
  const { resolver, request } = fixture();
  expect(await Promise.all([resolver.resolve(), resolver.resolve()])).toEqual([endpoints, endpoints]);
  expect(request).toHaveBeenCalledTimes(2);
  expect(await resolver.resolve()).toEqual(endpoints);
  expect(request).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(45_001);
  await resolver.resolve();
  expect(request).toHaveBeenCalledTimes(4);
});

it("正常解析时不发 HTTPS 查询", async () => {
  const { resolver, request } = fixture(ipv4);
  expect(await resolver.resolve()).toEqual({ stun: DIRECT_STUN });
  expect(request).not.toHaveBeenCalled();
});

it("保留单个有效地址族，拒绝内网、虚拟地址和异常 DNS 应答", async () => {
  const { resolver } = fixture("198.19.0.1", "192.168.0.1");
  expect(await resolver.resolve()).toEqual({ stun: DIRECT_STUN, stun6: endpoints.stun6 });
  const invalid = fixture("198.18.1.1", "198.19.1.1", "::1");
  expect(await invalid.resolver.resolve()).toEqual({ stun: DIRECT_STUN });
  invalid.request.mockImplementation(async () => Response.json({ Status: 0, Answer: [
    { name: "other.example", type: 1, TTL: 60, data: ipv4 }] }));
  expect(await new DirectStunResolver().resolve()).toEqual({ stun: DIRECT_STUN });
});

it("系统解析未返回时有总时限，超时不影响已有的默认通道", async () => {
  vi.useFakeTimers();
  const { resolver, request } = fixture();
  vi.mocked(lookup).mockImplementation(() => new Promise(() => {}));
  const pending = resolver.resolve();
  await vi.advanceTimersByTimeAsync(1500);
  expect(await pending).toEqual({ stun: DIRECT_STUN });
  expect(request).not.toHaveBeenCalled();
});

it("慢解析不阻塞本轮，完成后可给主机应答和后续重试复用", async () => {
  vi.useFakeTimers();
  const { resolver, request } = fixture();
  const reply = request.getMockImplementation()!;
  request.mockImplementation(async url => {
    await new Promise(resolve => setTimeout(resolve, 2300));
    return reply(url);
  });
  const first = resolver.resolve();
  await vi.advanceTimersByTimeAsync(1200);
  expect(await first).toEqual({ stun: DIRECT_STUN });
  await vi.advanceTimersByTimeAsync(1100);
  expect(resolver.current()).toEqual(endpoints);
  expect(await resolver.resolve()).toEqual(endpoints);
  expect(request).toHaveBeenCalledTimes(2);
});

it("HTTP 失败和网络异常不抛出会话错误，退回默认服务且短期内不重复请求", async () => {
  vi.useFakeTimers();
  const { resolver, request } = fixture();
  request.mockResolvedValueOnce(new Response(null, { status: 503 })).mockRejectedValueOnce(new TypeError("network"));
  expect(await resolver.resolve()).toEqual({ stun: DIRECT_STUN });
  expect(await resolver.resolve()).toEqual({ stun: DIRECT_STUN });
  expect(request).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(15_001);
  expect(await resolver.resolve()).toEqual(endpoints);
});

it.each(["A", "AAAA"])("单独收到 %s 时，前台截止即可使用该地址，迟到的另一族补入缓存", async fastType => {
  vi.useFakeTimers();
  const { resolver, request } = fixture();
  const reply = request.getMockImplementation()!;
  request.mockImplementation(async url => {
    const fast = new URL(url).searchParams.get("type") === fastType;
    await new Promise(resolve => setTimeout(resolve, fast ? 400 : 3100));
    return reply(url);
  });
  const pending = resolver.resolve();
  await vi.advanceTimersByTimeAsync(1200);
  const partial = fastType === "A" ? { stun: endpoints.stun } : { stun: DIRECT_STUN, stun6: endpoints.stun6 };
  expect(await pending).toEqual(partial);
  expect(resolver.current()).toEqual(partial);
  await vi.advanceTimersByTimeAsync(1900);
  expect(resolver.current()).toEqual(endpoints);
  expect(request).toHaveBeenCalledTimes(2);
});

it("一侧超时时，已验证的 IPv4 映射服务在自身 TTL 内仍可复用", async () => {
  vi.useFakeTimers();
  const { resolver, request } = fixture();
  const reply = request.getMockImplementation()!;
  request.mockImplementation(async url => {
    if (new URL(url).searchParams.get("type") === "AAAA") throw new TypeError("network");
    return reply(url);
  });
  await resolver.resolve();
  await vi.advanceTimersByTimeAsync(16_000);
  expect(resolver.current().stun).toBe(endpoints.stun);
  await resolver.resolve();
  expect(request.mock.calls.filter(([url]) => url.endsWith("type=A"))).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(resolver.current().stun).toBe(DIRECT_STUN);
});

it("系统正常解析时也提供独立的 IPv6 端点，不额外访问 HTTPS", async () => {
  const { resolver, request } = fixture(ipv4);
  vi.mocked(lookup).mockResolvedValueOnce({ address: ipv4, family: 4 }).mockResolvedValueOnce({ address: ipv6, family: 6 });
  expect(await resolver.resolve()).toEqual({ stun: DIRECT_STUN, stun6: endpoints.stun6 });
  expect(request).not.toHaveBeenCalled();
});

it("独立 IPv6 地址不可用时保留默认域名，不发送本地地址", async () => {
  for (const address of ["::1", "fe80::1", "fc00::1", "2001:db8::2"]) {
    const { resolver, request } = fixture(ipv4);
    vi.mocked(lookup).mockResolvedValueOnce({ address: ipv4, family: 4 }).mockResolvedValueOnce({ address, family: 6 });
    expect(await resolver.resolve()).toEqual({ stun: DIRECT_STUN });
    expect(request).not.toHaveBeenCalled();
  }
});
