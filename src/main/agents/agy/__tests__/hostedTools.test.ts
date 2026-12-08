// 普通 ACP 会话经会话级 MCP 调用 HCode 宿主工具：模拟 agy 进程通过真实 HTTP 调用宿主桥，验证声明、免审批范围、回合作用域与重载。
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { expect, it, vi } from "vitest";
import type { TurnOutcome } from "../../../../shared/collaboration.js";
import type { PermissionRequestEvent } from "../../../../shared/types.js";
import type { HostedRuntime } from "../../../sessions/researchRuntime.js";
import { AgySession } from "../agySession.js";

/** 模拟 agy acp：与真实 CLI 一样在会话加载时 tools/list 并记录；`hosted` 回合先申请工具权限再经 HTTP MCP 调用，`plain` 回合只申请权限。 */
function hostedMockProgram(sessionId: string, logPath: string) {
  return `#!${process.execPath}
    const readline = require("node:readline");
    const fs = require("node:fs");
    const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
    const update = (u) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: ${JSON.stringify(sessionId)}, update: u } });
    let server = null;
    let promptId = null;
    let mode = "";
    const finish = (text) => {
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
    };
    const permission = (id) => send({ jsonrpc: "2.0", id, method: "session/request_permission", params: {
      toolCall: { toolCallId: "tc-" + id, name: "mcp_hcode_echo_tool", args: { toolSummary: "echo" }, title: "Run mcp_hcode_echo_tool" },
      options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
    } });
    readline.createInterface({ input: process.stdin }).on("line", async (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      if (msg.method === "session/new" || msg.method === "session/load") {
        server = msg.params.mcpServers[0] ?? null;
        let listed = [];
        if (server) {
          const headers = Object.fromEntries(server.headers.map((header) => [header.name, header.value]));
          const response = await fetch(server.url, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/list", params: {} }) });
          const body = await response.json();
          listed = body.result ? body.result.tools.map((tool) => tool.name) : ["error:" + body.error.message];
        }
        fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ method: msg.method, params: msg.params, listed }) + "\\n");
        return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: ${JSON.stringify(sessionId)}, modes: { currentModeId: "default" } } });
      }
      if (msg.method && msg.method.startsWith("session/set_")) return send({ jsonrpc: "2.0", id: msg.id, result: {} });
      if (msg.method === "session/prompt") {
        promptId = msg.id;
        mode = msg.params.prompt[0].text.includes("hosted") ? "hosted" : "plain";
        return permission(mode === "hosted" ? 7001 : 7002);
      }
      if (msg.id === 7002) return finish("permission:" + msg.result.outcome.optionId);
      if (msg.id === 7001) {
        if (msg.result.outcome.optionId !== "allow") return finish("denied");
        const headers = Object.fromEntries(server.headers.map((header) => [header.name, header.value]));
        const response = await fetch(server.url, { method: "POST", headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo_tool", arguments: { value: "x" } } }) });
        const body = await response.json();
        finish(body.result.content[0].text);
      }
    });
  `;
}

it("agy 普通会话声明 HCode MCP 与系统提示附加，宿主工具免审批且仅在本回合有效，撤销后重载并恢复审批", async () => {
  const root = await mkdtemp(join(tmpdir(), "hcode-agy-hosted-"));
  const sessionId = randomUUID();
  const program = join(root, "acp-hosted-mock.cjs");
  const logPath = join(root, "sessions.jsonl");
  await writeFile(program, hostedMockProgram(sessionId, logPath), { mode: 0o755 });
  const permissions: PermissionRequestEvent[] = [];
  const outcomes: TurnOutcome[] = [];
  const runtime: HostedRuntime = { root, instructions: "HOSTED_INSTRUCTIONS", memoryInstructions: "MEMORY_INSTRUCTIONS", tools: [{
    name: "echo_tool", description: "echo", schema: { value: z.string() }, execute: async (input) => ({ echoed: input.value }),
  }] };
  const session = new AgySession({
    resolveLaunch: async (_cwd, args) => ({ path: program, cwd: root, env: {}, args }),
    emitRows: () => {},
    emitState: () => {},
    emitPermission: (event) => permissions.push(event),
    emitTurnOutcome: (event) => outcomes.push(event),
    onSettled: () => {},
  }, { key: randomUUID(), projectPath: root, permissionMode: "default", transport: "acp" });

  try {
    session.configureHosted(runtime, "MEMORY_SNAPSHOT");
    await session.send("hosted", [], [], "turn-1");
    await vi.waitFor(() => expect(outcomes).toHaveLength(1));
    expect(outcomes[0]).toMatchObject({ outcome: "succeeded", text: JSON.stringify({ echoed: "x" }) });
    expect(permissions).toHaveLength(0);

    const declared = (await readFile(logPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown>; listed: string[] });
    expect(declared[0]).toMatchObject({
      method: "session/new",
      listed: ["echo_tool", "await_tool_result"],
      params: {
        mcpServers: [{ type: "http", name: "hcode", url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/), headers: [{ name: "Authorization", value: expect.stringMatching(/^Bearer [a-f0-9]{64}$/) }] }],
        _meta: { antigravity: { systemPrompt: { append: expect.stringMatching(/^HOSTED_INSTRUCTIONS\nMEMORY_INSTRUCTIONS\n.*mcp_hcode_await_tool_result.*\nMEMORY_SNAPSHOT$/) } } },
      },
    });

    // 回合结束后同一端点不再执行宿主工具，避免迟到或 agy 自主回合越过源回合取消。
    const server = (declared[0]!.params.mcpServers as { url: string; headers: { name: string; value: string }[] }[])[0]!;
    const late = await fetch(server.url, { method: "POST", headers: { Authorization: server.headers[0]!.value, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo_tool", arguments: { value: "late" } } }) });
    expect(((await late.json()) as { error: { message: string } }).error.message).toContain("已结束");

    // 撤销宿主工具后以空 MCP 重载同一原生会话；同名工具不再免审批。
    session.configureHosted(undefined, undefined);
    const turn2 = session.send("plain", [], [], "turn-2");
    await vi.waitFor(() => expect(permissions).toHaveLength(1));
    expect(permissions[0]).toMatchObject({ toolUseId: "tc-7002" });
    session.respondPermission(permissions[0]!.interactionId, { decision: "deny" });
    await turn2;
    await vi.waitFor(() => expect(outcomes).toHaveLength(2));
    expect(outcomes[1]).toMatchObject({ outcome: "succeeded", text: "permission:deny" });
    const reloaded = (await readFile(logPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> });
    expect(reloaded[1]).toEqual({ method: "session/load", params: { sessionId, cwd: root, mcpServers: [] }, listed: [] });
  } finally {
    session.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("研究会话或其他项目不接受普通宿主工具", () => {
  const host = { resolveLaunch: async () => { throw new Error("不应启动"); }, emitRows: () => {}, emitState: () => {}, onSettled: () => {} };
  const ordinary = new AgySession(host, { key: randomUUID(), projectPath: "/repo", permissionMode: "default", transport: "acp" });
  expect(() => ordinary.configureHosted({ root: "/other", tools: [] }, undefined)).toThrow("项目归属不匹配");
  const legacy = new AgySession(host, { key: randomUUID(), projectPath: "/repo", permissionMode: "default", transport: "stream-json" });
  expect(() => legacy.configureHosted({ root: "/repo", tools: [] }, undefined)).toThrow("会话类型");
});
