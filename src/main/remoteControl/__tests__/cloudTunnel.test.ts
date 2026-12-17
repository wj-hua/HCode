import { describe, expect, it } from "vitest";
import { buildPairingQrUrl, buildTunnelWsUrl, normalizeGatewayOrigin } from "../cloudTunnel.js";

describe("cloudTunnel helpers", () => {
  it("normalizes gateway origin and derives WebSocket tunnel URL", () => {
    expect(normalizeGatewayOrigin("https://hcode.codelink.ltd/")).toBe("https://hcode.codelink.ltd");
    expect(normalizeGatewayOrigin("http://127.0.0.1:18094/path")).toBe("http://127.0.0.1:18094");
    expect(normalizeGatewayOrigin("ftp://example.com")).toBeNull();
    expect(normalizeGatewayOrigin("")).toBeNull();

    expect(buildTunnelWsUrl("https://hcode.codelink.ltd")).toBe("wss://hcode.codelink.ltd/gw/v1/tunnel");
    expect(buildTunnelWsUrl("http://127.0.0.1:18094")).toBe("ws://127.0.0.1:18094/gw/v1/tunnel");
  });

  it("encodes pairing code, local access token, and machine name into QR URL", () => {
    const url = buildPairingQrUrl("482913", "secret+token/1", "Mac mini");
    const parsed = new URL(url);
    expect(parsed.protocol).toBe("gtools:");
    expect(parsed.host).toBe("hcode");
    expect(parsed.pathname).toBe("/pair");
    expect(parsed.searchParams.get("code")).toBe("482913");
    expect(parsed.searchParams.get("token")).toBe("secret+token/1");
    expect(parsed.searchParams.get("name")).toBe("Mac mini");
  });
});
