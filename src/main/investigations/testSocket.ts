// 排查集成测试共用真实的本机传输，只读取一行回执，并核对不包含入口令牌。
import { createConnection } from "node:net";
import { expect } from "vitest";
import type { InvestigationGrant } from "../../shared/investigations.js";

export function exchange(grant: InvestigationGrant, body: unknown) {
  const socket = createConnection(grant.socket);
  socket.write(Buffer.isBuffer(body) ? body : JSON.stringify(body) + "\n");
  let response = "";
  socket.on("data", chunk => response += chunk);
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    socket.on("error", reject);
    socket.on("end", () => {
      try {
        expect(response.endsWith("\n")).toBe(true);
        expect(response).not.toContain(grant.token);
        resolve(JSON.parse(response));
      } catch (error) { reject(error); }
    });
  });
}
