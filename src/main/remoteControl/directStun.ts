// 为默认 STUN 提供双栈地址，物理网卡无法使用代理虚拟地址。
// 查询固定域名，不向解析服务传送节点、会话、SDP 或用户填写的地址。
import { lookup } from "node:dns/promises";
import { isIPv4, isIPv6 } from "node:net";
import { DIRECT_STUN, DIRECT_STUN_HOST, parseStun } from "../../shared/directTransfer.js";

const PROXY_ADDRESS = /^198\.1[89]\./;
const PREPARE_MS = 1200;
const LOOKUP_MS = 5000;
const CACHE_SECONDS = 600;
const RETRY_SECONDS = 15;
type RecordType = 1 | 28;
type CachedRecord = { url?: string; expires: number };
type Addresses = { stun: string; stun6?: string };
type RecordAnswer = { name: string; type: number; data: string; TTL: number };
type Reply = { Status: number; TC: boolean; Question: RecordAnswer[]; Answer?: RecordAnswer[] };

/** 只接受 HTTPS 应答中归属默认服务的公网地址，避免把保留地址发给远端设备。 */
function publicAddress(address: string, type: number) {
  if (type === 28) return isIPv6(address) && /^[23][0-9a-f]{3}:/i.test(address) && !/^2001:0?db8:/i.test(address);
  if (!isIPv4(address) || PROXY_ADDRESS.test(address)) return false;
  if (/^(192\.0\.(0|2)|198\.51\.100|203\.0\.113)\./.test(address)) return false;
  const [first, second] = address.split(".").map(Number) as [number, number];
  return first > 0 && first < 224 && first !== 10 && first !== 127 &&
    !(first === 100 && second >= 64 && second <= 127) && !(first === 169 && second === 254) &&
    !(first === 172 && second >= 16 && second <= 31) && !(first === 192 && second === 168);
}

/** 两个地址族独立校验。单侧超时或记录不合规时保留另一侧，不接受跳转到其他域。 */
async function query(type: RecordType, signal: AbortSignal) {
  const url = "https://cloudflare-dns.com/dns-query?name=" + DIRECT_STUN_HOST + "&type=" + (type === 1 ? "A" : "AAAA");
  try {
    const response = await fetch(url, { signal, redirect: "error", headers: { accept: "application/dns-json" } });
    if (!response.ok) return;
    const reply = await response.json() as Reply;
    const matches = (record: RecordAnswer) => record?.type === type &&
      (record.name === DIRECT_STUN_HOST || record.name === DIRECT_STUN_HOST + ".");
    if (reply?.Status !== 0 || reply.TC !== false || reply.Question?.length !== 1 ||
        !matches(reply.Question[0]!) || !Array.isArray(reply.Answer)) return;
    return reply.Answer.find(record => matches(record) && Number.isSafeInteger(record.TTL) &&
      record.TTL > 0 && typeof record.data === "string" && publicAddress(record.data, type));
  } catch (error) {
    if (!signal.aborted && !(error instanceof TypeError || error instanceof SyntaxError)) throw error;
  }
}

/** 每个地址族独立生效、独立过期。临时解析失败只限制该族重查频率。 */
export class DirectStunResolver {
  private pending?: Promise<void>;
  private readonly records = new Map<RecordType, CachedRecord>();

  private fresh(type: RecordType) {
    const record = this.records.get(type);
    return record && Date.now() < record.expires ? record : undefined;
  }

  /** 协商时只读取已收到且未过期的结果，不能等另一族完成才提供给原生进程。 */
  current(): Addresses {
    return { stun: this.fresh(1)?.url ?? DIRECT_STUN, stun6: this.fresh(28)?.url };
  }

  /** 超过前台预算就返回当前快照，后台继续补全另一族，供主机应答或重试使用。 */
  async resolve() {
    if (this.fresh(1) && this.fresh(28)) return this.current();
    this.pending ??= this.refresh().finally(() => { this.pending = undefined; });
    const deadline = Promise.withResolvers<void>();
    const timer = setTimeout(deadline.resolve, PREPARE_MS);
    try {
      await Promise.race([this.pending, deadline.promise]);
      return this.current();
    } finally {
      clearTimeout(timer);
    }
  }

  private async refresh() {
    const controller = new AbortController();
    const { signal } = controller;
    const timeout = setTimeout(() => controller.abort(), LOOKUP_MS);
    try {
      // 系统 lookup 不接受 AbortSignal；迟到的结果不得启动外部请求。
      const expired = new Promise<undefined>(resolve => signal.addEventListener("abort", () => resolve(undefined), { once: true }));
      const local = await Promise.race([lookup(DIRECT_STUN_HOST, { family: 4 }), expired]);
      if (!local) {
        this.deferMissing();
        return;
      }
      if (!PROXY_ADDRESS.test(local.address)) {
        // 浏览器可能只对域名进行 IPv4 探测。保留原域名，并补充系统返回的全球单播 IPv6。
        this.records.clear();
        const result = await Promise.race([lookup(DIRECT_STUN_HOST, { family: 6 }), expired]);
        const url = result?.family === 6 && publicAddress(result.address, 28)
          ? parseStun("[" + result.address + "]") : undefined;
        this.records.set(28, { url, expires: Date.now() + RETRY_SECONDS * 1000 });
        this.deferMissing();
        return;
      }
      await Promise.all([this.refreshRecord(1, signal), this.refreshRecord(28, signal)]);
    } catch (error) {
      if (!(error instanceof Error && "syscall" in error && error.syscall === "getaddrinfo")) throw error;
      this.deferMissing();
    } finally {
      clearTimeout(timeout);
    }
  }

  /** 稳定的 A 记录不能因为 AAAA 失败而提前失效，反之亦然。 */
  private async refreshRecord(type: RecordType, signal: AbortSignal) {
    if (this.fresh(type)) return;
    const answer = await query(type, signal);
    const url = answer && parseStun(type === 1 ? answer.data : "[" + answer.data + "]");
    const seconds = answer ? Math.min(answer.TTL, CACHE_SECONDS) : RETRY_SECONDS;
    this.records.set(type, { url, expires: Date.now() + seconds * 1000 });
  }

  private deferMissing() {
    for (const type of [1, 28] as const) {
      if (!this.fresh(type)) this.records.set(type, { expires: Date.now() + RETRY_SECONDS * 1000 });
    }
  }
}
