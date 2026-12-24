// 用受控的网关控制帧驱动真实回环 HTTP 请求，验证单个请求不会中断云隧道。
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CloudRelayTunnel } from "../cloudTunnel.js";

class TestGateway {
  static readonly OPEN = 1;
  readonly readyState = TestGateway.OPEN;
  readonly replies: Record<string, unknown>[] = [];
  private onMessage!: (event: { data: string }) => void;

  addEventListener(name: string, listener: (event: { data: string }) => void) {
    if (name === "message") this.onMessage = listener;
  }

  send(data: string | Buffer) {
    if (typeof data === "string") this.replies.push(JSON.parse(data));
  }

  close() {}

  // 同步调用真实消息回调，让未捕获异常直接落在对应测试上。
  receive(message: Record<string, unknown>) {
    this.onMessage({ data: JSON.stringify(message) });
  }

  request(id: number, path: string, fields: Record<string, unknown> = {}) {
    this.receive({ t: "req_start", id, method: "GET", path, headers: [], ...fields });
    this.receive({ t: "req_end", id });
  }
}

let gateway: TestGateway;
let tunnel: CloudRelayTunnel;
let server: ReturnType<typeof createServer>;
let received: { url: string | undefined; headers: IncomingHttpHeaders }[];

beforeEach(async () => {
  received = [];
  server = createServer((request, response) => {
    received.push({ url: request.url, headers: request.headers });
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  vi.stubGlobal("WebSocket", class extends TestGateway {
    constructor() {
      super();
      gateway = this;
    }
  });
  tunnel = new CloudRelayTunnel(() => {});
  tunnel.start({
    gatewayUrl: "https://gateway.invalid", localPort: (server.address() as AddressInfo).port,
    nodeId: "test", nodeToken: "test", appVersion: "test",
  });
  gateway.receive({ t: "ready" });
});

afterEach(async () => {
  tunnel.stop();
  vi.unstubAllGlobals();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

it("转发中文、空格与混合编码，保留已转义的路径和查询串及隧道凭据", async () => {
  gateway.request(1, "/文件/a b%2Fcafé📄.txt?name=张 三&raw=%2B+%25&raw=%2f", {
    headers: [["X-HCode-Cloud-Proof", "spoof"], ["X-Forwarded-Prefix", "/n/test"], ["X-Forwarded-Proto", "https"]],
  });
  await vi.waitFor(() => expect(gateway.replies).toContainEqual({ t: "res_end", id: 1 }));
  expect(received[0]?.url).toBe("/%E6%96%87%E4%BB%B6/a%20b%2Fcaf%C3%A9%F0%9F%93%84.txt?name=%E5%BC%A0%20%E4%B8%89&raw=%2B+%25&raw=%2f");
  expect(tunnel.ownsRequest(received[0]!.headers, "test")).toBe(true);
  expect(received[0]!.headers["x-hcode-cloud-proof"]).not.toBe("spoof");
});

it("并发流失败时保留未结束的请求、重复头和路径中的字面符号", async () => {
  gateway.receive({
    t: "req_start", id: 1, method: "GET", path: "/100% #K",
    headers: [["X-Tag", "one"], ["x-tag", "two"]],
  });
  gateway.request(2, "/invalid", { headers: [["X-Test", "invalid\nvalue"]] });
  gateway.receive({ t: "req_abort", id: 2 });
  gateway.receive({ t: "req_end", id: 1 });
  await vi.waitFor(() => expect(gateway.replies).toContainEqual({ t: "res_end", id: 1 }));
  expect(gateway.replies).toContainEqual(expect.objectContaining({ t: "res_error", id: 2 }));
  expect(received).toMatchObject([{ url: "/100%25%20%23%E2%84%AA", headers: { "x-tag": "one, two" } }]);
});

it.each([
  { path: "invalid" },
  { path: "/test", headers: [["X-Test", null]] },
  { path: "/bad\r\npath" },
  { path: "/bad\ud800" },
  { path: "/test", method: "BAD METHOD" },
  { path: "/test", headers: [["Invalid Header", "private"]] },
  { path: "/test", headers: [["X-Test", "private\nvalue"]] },
])("异常请求只返回一次脱敏错误，同一连接仍可转发请求和心跳 %#", async (fields) => {
  gateway.request(1, fields.path, fields);
  gateway.receive({ t: "ping", ts: 123 });
  gateway.request(2, "/api/test?value=%E4%B8%AD");
  await vi.waitFor(() => expect(gateway.replies).toContainEqual({ t: "res_end", id: 2 }));
  expect(gateway.replies.filter((reply) => reply.id === 1)).toEqual([
    { t: "res_error", id: 1, message: expect.any(String) },
  ]);
  expect(JSON.stringify(gateway.replies)).not.toMatch(/private|Invalid Header|BAD METHOD|bad/);
  expect(gateway.replies).toContainEqual({ t: "pong", ts: 123 });
  expect(tunnel.getStatus().state).toBe("connected");
  expect(received.map((request) => request.url)).toEqual(["/api/test?value=%E4%B8%AD"]);
});
