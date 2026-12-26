// 仅在 Claude 额度自动刷新前校验本机访问 IPLeak 时的公网 IP，不推断代理节点或改动路由。
import { get } from "node:https";
import { isIP } from "node:net";

const IP_LEAK_URL = "https://ipleak.net/json/";
const TIMEOUT_MS = 5_000;
const RESPONSE_LIMIT = 4096;
const FAILURE = "IPLeak 出口 IP 检测失败，请检查网络后重试";

/** 仅空字符串表示用户显式关闭限制。拒绝网段、主机名、带接口标识的地址。 */
export function validateAllowedIp(value: unknown): string {
  if (value === "") return "";
  if (typeof value !== "string" || value.includes("%") || !isIP(value)) {
    throw new Error("请输入一个有效的 IPv4 或 IPv6 地址");
  }
  return isIP(value) === 6 ? new URL("https://[" + value + "]").hostname.slice(1, -1) : value;
}

/** IPLeak 仅使用 ip 字段，响应中的地理位置、运营商等信息不记录也不参与判断。 */
export function parseIpLeakResponse(body: string): string {
  try {
    const payload: unknown = JSON.parse(body);
    if (payload && typeof payload === "object" && "ip" in payload && payload.ip !== "") {
      return validateAllowedIp(payload.ip);
    }
  } catch (error) {
    throw new Error(FAILURE, { cause: error });
  }
  throw new Error(FAILURE);
}

/** 每次新建 HTTPS 连接，防止切换代理后复用旧出口。不发送凭据，不跟随重定向。 */
export function detectExitIp(): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = get(IP_LEAK_URL, {
      agent: false, signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: "application/json", "Cache-Control": "no-cache" },
    }, response => {
      response.on("error", error => reject(new Error(FAILURE, { cause: error })));
      if (response.statusCode !== 200 || response.headers["content-type"]?.split(";")[0] !== "application/json") {
        response.destroy();
        reject(new Error(FAILURE));
        return;
      }
      let body = "";
      response.setEncoding("utf8");
      response.on("data", chunk => {
        body += chunk;
        if (body.length > RESPONSE_LIMIT) response.destroy(new Error(FAILURE));
      });
      response.on("end", () => {
        try { resolve(parseIpLeakResponse(body)); }
        catch (error) { reject(error); }
      });
    });
    request.on("error", error => reject(new Error(FAILURE, { cause: error })));
  });
}

/** 仅供额度服务在真正发起自动查询之前调用。探测不携带用户设置的 IP。 */
export class ClaudeQuotaIp {
  constructor(private readonly readIp: () => string, private readonly probe = detectExitIp) {}

  /** 空设置保持原行为，其他情况只有检测成功且设置未变才允许本轮查询。 */
  async pauseReason(): Promise<string | undefined> {
    const configured = this.readIp();
    if (configured === "") return;
    let expected: string;
    try {
      expected = validateAllowedIp(configured);
    } catch {
      return "指定的出口 IP 无效，请检查设置";
    }
    let actual: string;
    try {
      actual = await this.probe();
    } catch {
      return FAILURE;
    }
    if (configured !== this.readIp()) return "出口 IP 设置已变更，等待下次自动刷新";
    if (expected !== actual) return "IPLeak 检测到的出口 IP 与指定地址不匹配";
  }
}
