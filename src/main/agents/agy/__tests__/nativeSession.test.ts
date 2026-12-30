// 只在临时目录运行 Node 替身，走真实 ACP / stream-json 传输，验证账号无关的会话派发边界。
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TurnOutcome } from "../../../../shared/collaboration.js";
import type { AgentSendParams } from "../../types.js";
import { AgyAgent } from "../agyAgent.js";

vi.mock("node:os", async original => ({ ...await original<typeof import("node:os")>(), homedir: () => "/mock/empty-home" }));

// 受限研究经 init 交付身份，普通会话经 session/new 或 session/load 交付。只有收到用户消息才会留下标记。
const program = `#!${process.execPath}
const fs = require("node:fs");
const id = process.env.FIXTURE_ID;
const send = event => console.log(JSON.stringify(event));
const arg = key => process.argv[process.argv.indexOf(key)+1];
if (process.argv[2]==="models") {
  console.log(fs.readFileSync(process.env.CATALOG,"utf8"));
  process.exit(0);
}
if (process.argv.includes("--agent")) {
  send({ event:"init", conversation_id:id, init:{agent:arg("--agent"),model:arg("--model")} });
  if (process.env.SCENARIO==="late") send({ event:"result", result:{ status:"SUCCESS",response:"stale",num_turns:1,conversation_id:id } });
}
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
  const msg=JSON.parse(line);
  const reply=result=>send({jsonrpc:"2.0",id:msg.id,result});
  if (msg.method==="session/new" || msg.method==="session/load") {
    reply({sessionId:id,modes:{currentModeId:"default"}});
  } else if (msg.event==="user" || msg.method==="session/prompt") {
    fs.writeFileSync(process.env.MARKER,"sent");
    if (msg.method) reply({stopReason:process.env.SCENARIO==="incomplete"?"max_tokens":"end_turn"});
    else send({event:"result",result:{status:"SUCCESS",response:"ok",num_turns:1,conversation_id:id}});
  } else if (msg.id) reply({});
});
`;

let root: string;
let marker: string;
let catalog: string;
let agent: AgyAgent;
let nativeId: string;
let scenario: string;
const outcomes: TurnOutcome[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hcode-agy-native-"));
  const path = join(root, "fixture.cjs");
  marker = join(root, "delivered");
  catalog = join(root, "catalog");
  nativeId = randomUUID();
  scenario = "";
  writeFileSync(path, program, { mode: 0o700 });
  writeFileSync(catalog, "gemini-example-high\tExample (High)");
  agent = new AgyAgent({
    rows() {}, state() {}, permission() {}, permissionResolved() {}, quotaStale() {}, commands() {}, indexChanged() {},
    turnOutcome: outcome => outcomes.push(outcome),
  }, () => ({ MARKER: marker, CATALOG: catalog, FIXTURE_ID: nativeId, SCENARIO: scenario }), () => path, join(root, "research"));
  vi.spyOn(agent, "getStatus").mockResolvedValue({ kind: "agy", path, found: true, version: "1.4.3" });
});

afterEach(() => {
  agent.dispose();
  outcomes.length = 0;
  rmSync(root, { recursive: true, force: true });
});

function request(research: boolean): AgentSendParams {
  return { agent: "agy", text: "合成排查", sessionKey: randomUUID(), projectPath: root, permissionMode: "default",
    model: "gemini-example", ...(research && { research: { root } }) };
}

it.each([false, true])("agy 新建和续接在宿主确认前均不发送正文，研究模式 %s", async research => {
  const gate = Promise.withResolvers<void>();
  const checkpoint = vi.fn(async (_id: string) => gate.promise);
  await agent.send({ ...request(research), onNativeSession: checkpoint });
  await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledWith(nativeId));
  expect(existsSync(marker)).toBe(false);
  gate.resolve();
  await vi.waitFor(() => expect(outcomes[0]).toMatchObject({ outcome: "succeeded", nativeSessionId: nativeId }));
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);
  const denied = vi.fn(async () => { throw new Error("拒绝续接"); });
  await agent.send({ ...request(research), resumeSessionId: nativeId, onNativeSession: denied });
  await vi.waitFor(() => expect(outcomes[1]).toMatchObject({ outcome: "failed", error: "拒绝续接" }));
  expect(denied).toHaveBeenCalledWith(nativeId);
  expect(existsSync(marker)).toBe(false);
});

it("agy ACP 在身份确认中撤销时，等待进程结束但不提交正文", async () => {
  const gate = Promise.withResolvers<void>();
  const checkpoint = vi.fn(async (_id: string) => gate.promise);
  const input = request(false);
  await agent.send({ ...input, onNativeSession: checkpoint });
  await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledWith(nativeId));
  await agent.interrupt(input.sessionKey);
  gate.resolve();
  await vi.waitFor(() => expect(outcomes[0]?.outcome).toBe("cancelled"));
  expect(existsSync(marker)).toBe(false);
});

it("刷新编码模型时替换旧目录中的思考强度", async () => {
  expect(await agent.listModels()).toContainEqual(expect.objectContaining({ value: "gemini-example", efforts: ["high"] }));
  writeFileSync(catalog, "gemini-example-low\tExample (Low)");
  expect(await agent.listModels(true)).toContainEqual(expect.objectContaining({ value: "gemini-example", efforts: ["low"] }));
});

it("受限角色在正文送达前返回的旧结果不能确认本轮", async () => {
  scenario = "late";
  const gate = Promise.withResolvers<void>();
  const checkpoint = vi.fn(async (_id: string) => gate.promise);
  await agent.send({ ...request(true), onNativeSession: checkpoint });
  await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledWith(nativeId));
  expect(outcomes).toHaveLength(0);
  gate.resolve();
  await vi.waitFor(() => expect(outcomes[0]).toMatchObject({ outcome: "succeeded", text: "ok" }));
});

it("ACP 因输出上限提前退出时不能报排查成功", async () => {
  scenario = "incomplete";
  await agent.send({ ...request(false), onNativeSession: async () => {} });
  await vi.waitFor(() => expect(outcomes[0]).toMatchObject({ outcome: "failed", text: "" }));
});
