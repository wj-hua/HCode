// 使用本机临时可执行替身验证两类 CLI 的进程、协议与撤销，不读取用户配置或连接模型。
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InferenceHost } from "./host.js";
import type { InferenceGrant } from "../../shared/inference.js";

const result = { category: "notice", needsReply: true, candidate: false, evidenceIds: ["m1"] };
const evidence = [{ id: "m1", text: "合成消息不进入进程参数" }];
const channels = { resolve: vi.fn(() => { throw new Error("不允许回退 API"); }) };
let root: string;
let host: InferenceHost;
let executable: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hcl-"));
  executable = join(root, "mock");
  const getStatus = async () => ({ kind: "codex" as const, found: true, path: executable, version: "test" });
  const listModels = async (refresh?: boolean) => [
    { value: "tiny", label: "轻量", efforts: refresh ? ["low", "high", "--help"] : ["removed"] },
    { value: "preset", label: "静态别名", efforts: ["high"], presetEfforts: true as const },
    { value: "basic", label: "固定强度" }, { value: "--help", label: "异常项" },
  ];
  const cli = { getStatus, listModels };
  host = new InferenceHost(channels, root, {
    codex: cli, claude: cli,
    env: () => ({ HOME: root, PATH: "/usr/bin", GWORKLOOP_HCODE_TOKEN: "mock", CLAUDE_CONFIG_DIR: "/mock" }),
  });
});

afterEach(() => {
  host.revoke();
  expect(channels.resolve).not.toHaveBeenCalled();
  rmSync(root, { recursive: true, force: true });
});

function run(auth: InferenceGrant, detailed = false) {
  const envelope = { version: 1, op: "run", ...(detailed && {usageDetails: true}), profile: "gworkloop", revision: auth.revision, token: auth.token,
    request: { version: 1, requestId: randomUUID(), purpose: "classify", schema: "triage-probe.v1", evidence, maxOutputTokens: 256 } };
  return new Promise<unknown>((resolve, reject) => {
    const socket = createConnection(auth.socket);
    let line = "";
    socket.on("error", reject);
    socket.on("data", chunk => line += chunk);
    socket.on("end", () => resolve(JSON.parse(line)));
    socket.write(JSON.stringify(envelope) + "\n");
  });
}

function mock(output: unknown[], flags: string[] = [], end = "") {
  const lines = output.map(frame => JSON.stringify(frame)).join("\n");
  const body = [
    "#!" + process.execPath,
    'const fs=require("node:fs"); const input=fs.readFileSync(0,"utf8"); const args=process.argv.slice(2);',
    'if (!input.includes("合成消息") || args.join(" ").includes("合成消息") || process.env.GWORKLOOP_HCODE_TOKEN) process.exit(2);',
    'if (fs.readdirSync(".").length || !args.includes("tiny")) process.exit(3);',
    'if (!' + JSON.stringify(flags) + '.every(flag=>args.includes(flag))) process.exit(4);',
    'console.log(' + JSON.stringify(lines) + ');', end,
  ];
  writeFileSync(executable, body.join("\n"), { mode: 0o700 });
}

const answer = {type:"item.completed",item:{type:"agent_message",text:JSON.stringify(result)}};
const finished = {type:"turn.completed",usage:{input_tokens:18,cached_input_tokens:10,output_tokens:7}};

it.each(["codex", "claude"] as const)("%s 按本次桌面授权传入强度，重新启用跟随默认时不再传递", async source => {
  const output = source === "codex" ? [answer, finished] : [
    { type: "result", subtype: "success", is_error: false, result: JSON.stringify(result) },
  ];
  const effort = source === "codex" ? "low" : "high";
  const [flag, value] = source === "codex" ? ["-c", 'model_reasoning_effort="low"'] : ["--effort", "high"];
  const marker = join(root, "arguments");
  const args = (): string[] => JSON.parse(readFileSync(marker, "utf8"));
  mock(output, [], 'fs.writeFileSync(' + JSON.stringify(marker) + ',JSON.stringify(args));');
  const config = { source, selection: "tiny" };
  const auth = await host.enable({ ...config, effort });
  expect(auth.effort).toBe(effort);
  expect(host.status()?.effort).toBe(effort);
  expect(await run(auth)).toMatchObject({ ok: true, result });
  const received = args();
  expect(received.some((arg, index) => arg === flag && received[index + 1] === value)).toBe(true);

  const next = await host.enable(config);
  expect(host.status()?.effort).toBeUndefined();
  expect(await run(next)).toMatchObject({ ok: true, result });
  expect(args().some(arg => arg === "--effort" || arg.startsWith("model_reasoning_effort="))).toBe(false);
});

it("只接受刷新后所选 CLI 模型支持的安全档位，不回退默认值", async () => {
  for (const source of ["codex", "claude"]) {
    for (const effort of ["removed", " high", "--help", "", null]) {
      await expect(host.enable({ source, selection: "tiny", effort })).rejects.toThrow();
    }
    await expect(host.enable({ source, selection: "basic", effort: "low" })).rejects.toThrow();
    await expect(host.enable({ source, selection: "preset", effort: "high" })).rejects.toThrow();
    expect(host.status()).toBeNull();
  }
});

it("Codex 临时分类不读取 API，缓存输入不重复累计，修改同名 API 渠道不撤销 CLI", async () => {
  mock([{type:"thread.started"}, {type:"turn.started"}, answer, finished],
    ["exec","--ephemeral","--ignore-user-config","--ignore-rules","read-only","--json","features.shell_tool=false","-"]);
  const auth = await host.enable({source:"codex",selection:"tiny"});
  host.revoke("tiny");
  expect(await run(auth)).toMatchObject({ok:true,model:"codex/tiny",usage:{input:18,output:7},result});
});

it("Claude 单轮不保存会话，校验完成状态，累加缓存输入", async () => {
  mock([{type:"result",subtype:"success",is_error:false,result:JSON.stringify(result),
    usage:{input_tokens:4,cache_read_input_tokens:6,cache_creation_input_tokens:8,output_tokens:7}}],
    ["--print","--no-session-persistence","--strict-mcp-config","--tools","","--max-turns","1"]);
  const auth = await host.enable({source:"claude",selection:"tiny"});
  expect(await run(auth)).toMatchObject({ok:true,model:"claude/tiny",usage:{input:18,output:7},result});
  mock([{type:"result",subtype:"success",is_error:true,result:JSON.stringify(result)}]);
  expect(await run(auth)).toMatchObject({ok:false});
});

it("工具事件、缺少终态、证据越界、异常退出都不能返回建议或泄露诊断", async () => {
  const auth = await host.enable({source:"codex",selection:"tiny"});
  for (const frames of [
    [{type:"item.started",item:{type:"command_execution"}},answer,finished],
    [answer], [{...answer,item:{type:"agent_message",text:JSON.stringify({...result,evidenceIds:["m9"]})}},finished],
  ]) {
    mock(frames);
    expect(await run(auth)).toEqual({ok:false,version:1,code:"invalid_response"});
  }
  mock([answer,finished], [], 'console.error("mock-secret");process.exit(1)');
  expect(await run(auth)).toEqual({ok:false,version:1,code:"unavailable"});
});

it("未列出的模型、缺少 CLI 和旧配置不能自动切到其他渠道", async () => {
  await expect(host.enable({source:"codex",selection:"missing"})).rejects.toThrow();
  const apiOnly = new InferenceHost(channels, root);
  await expect(apiOnly.enable({source:"claude",selection:"tiny"})).rejects.toThrow();
  await expect(host.enable({selection:"tiny",limit:1})).rejects.toThrow();
});

it("目录中的选项不能被解释为 CLI 参数", async () => {
  await expect(host.enable({ source: "claude", selection: "--help" }).then(grant => grant.selection)).rejects.toThrow();
});

it("切换执行路径时中止在途 CLI 并回收工作目录，其他来源的变更不影响运行", async () => {
  const marker = join(root, "started");
  mock([], [], 'fs.writeFileSync(' + JSON.stringify(marker) + ',process.cwd());setInterval(()=>{},1000)');
  const auth = await host.enable({ source: "codex", selection: "tiny" });
  const pending = run(auth);
  await vi.waitFor(() => expect(existsSync(marker)).toBe(true));
  const directory = readFileSync(marker, "utf8");
  host.revokeCli("claude");
  expect(host.status()?.revision).toBe(auth.revision);
  host.revokeCli("codex");
  expect(await pending).toMatchObject({ ok: false, code: "cancelled" });
  await vi.waitFor(() => expect(existsSync(directory)).toBe(false));
  expect(host.status()).toBeNull();
});

it("轻量分析拒绝旧版或伪造的 agy 配置，既不启动原生会话也不回退到 API", async () => {
  await expect(host.enable({ source: "agy", selection: "gemini-test" })).rejects.toThrow("请选择轻量分析来源与模型");
  expect(host.status()).toBeNull();
});

it("用量明细须显式请求，Codex 缓存命中已含在输入内，缺失不能推断为零", async () => {
  const auth = await host.enable({source:"codex",selection:"tiny"});
  mock([answer,finished]);
  expect(await run(auth)).toMatchObject({ok:true});
  expect(await run(auth,true)).toMatchObject({ok:true,usage:{input:18,output:7,cachedInput:10}});
  const legacy = await run(auth) as {usage:unknown};
  expect(legacy.usage).toEqual({input:18,output:7});
  for (const cached of [0, undefined, -1, 19, "10"]) {
    mock([answer,{...finished,usage:{...finished.usage,cached_input_tokens:cached}}]);
    const response = await run(auth,true) as {usage:unknown};
    expect(response.usage).toEqual({input:18,output:7,...(cached === 0 && {cachedInput:0})});
  }
});

it("Claude 分别核算读缓存与创建缓存，明细不改变总计", async () => {
  mock([{type:"result",subtype:"success",is_error:false,result:JSON.stringify(result),
    usage:{input_tokens:4,cache_read_input_tokens:6,cache_creation_input_tokens:8,output_tokens:7}}]);
  const auth = await host.enable({source:"claude",selection:"tiny"});
  expect(await run(auth,true)).toMatchObject({ok:true,usage:{input:18,output:7,cachedInput:6,cacheWrite:8}});
});

it("Codex 分类省略工作环境和交互工具，不挂载项目目录或关闭权限说明", async () => {
  const marker = join(root, "classification-args");
  mock([answer, finished], [], `fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify(args));`);
  const auth = await host.enable({ source: "codex", selection: "tiny" });
  expect(await run(auth)).toMatchObject({ ok: true, result });
  const args: string[] = JSON.parse(readFileSync(marker, "utf8"));
  const settings = args.filter((_, index) => args[index - 1] === "-c");
  expect(settings).toEqual(expect.arrayContaining([
    "include_environment_context=false", "tools.experimental_request_user_input.enabled=false",
    "features.sleep_tool=false", 'features.code_mode.excluded_tool_namespaces=["functions","clock"]',
  ]));
  expect(settings).not.toContain("include_permissions_instructions=false");
  expect(args.some(arg => /^(--add-dir|--cd|-C)(=|$)/.test(arg))).toBe(false);
});

it("Codex 分类禁用多 Agent 工具，独立指令不含证据且结束后回收", async () => {
  const marker = join(root, "instruction");
  mock([answer, finished], ["skills.include_instructions=false", "skills.max_context_tokens=1",
    "skills.bundled.enabled=false", "plugins._default.enabled=false", "features.plugins=false",
    "agents.enabled=false", "features.multi_agent=false", "features.multi_agent_v2=false",
    "--ephemeral", "--ignore-rules", "--ignore-user-config", "read-only", "features.shell_tool=false"], `
    const file = JSON.parse(args.find(arg => arg.startsWith("model_instructions_file=")).split("=")[1]);
    const fixed = fs.readFileSync(file,"utf8");
    if ((fs.statSync(file).mode & 0o077) || fixed.includes("合成消息") || !fixed.includes("禁止使用工具")) process.exit(5);
    fs.writeFileSync(${JSON.stringify(marker)},file);`);
  const auth = await host.enable({source:"codex",selection:"tiny"});
  expect(await run(auth)).toMatchObject({ok:true});
  expect(existsSync(readFileSync(marker,"utf8"))).toBe(false);
});
