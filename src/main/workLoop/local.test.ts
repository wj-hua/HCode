// 独立目录、真实子进程与 Unix socket。仅执行器使用替身，不读取账号、不发起真实模型调用。
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { InferenceHost } from "../inference/host.js";
import { InvestigationHost } from "../investigations/host.js";
import { startLocalCli } from "./local.js";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

async function setup() {
  const home = mkdtempSync("/tmp/hcode-user-");
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const analysis = new InferenceHost({ resolve() { throw new Error("不得读取渠道"); } }, "/tmp", {
    codex: { getStatus: async () => ({kind:"codex",found:true,path:join(home,"model")}), listModels: async () => [
      {value:"demo",label:"demo",efforts:["low"]}] }, claude: {} as never, env: () => ({}),
  });
  const approve = vi.fn(async (_path: string, _text: string, _signal: AbortSignal) => false);
  const run = vi.fn(async () => ({ state: "succeeded" as const, sessionId: "native", sessionKey: "key", summary: "完成" }));
  const coding = new InvestigationHost({ready:()=>true,capabilities:async()=>({}),projectIdentity:()=>home,occupied:()=>false,run},
    "/tmp", approve);
  const focus=vi.fn();
  const catalog=vi.fn(()=>[home,home,join(home,"界面 项目")]);
  const {close} = await startLocalCli(home, "test", analysis, coding, false, undefined, {catalog,focus});
  cleanup.push(() => { close(); analysis.revoke(); coding.revoke(); });
  const cli = (args:string[], body?:object, env = {}) => new Promise<any>((resolve,reject)=>{
    const child = execFile(process.execPath, ["scripts/hcode.mjs",...args,"--json"], {env:{HOME:home,...env}},
      (error,stdout,stderr)=>{
        try {
          const result = JSON.parse(stdout);
          expect(stderr).toBe("");
          expect(error?.code ?? 0).toBe(result.ok ? 0 : 1);
          resolve(result);
        } catch (problem) { reject(problem); }
      });
    child.stdin!.end(body ? JSON.stringify(body) : "");
  });
  return {home,analysis,coding,cli,approve,run,catalog,focus};
}

it("未配置令牌时自动发现，仅返回已启用能力，撤权与重新启用实时生效",async()=>{
  const {home,analysis,coding,cli}=await setup();
  expect(await cli(["status"])).toMatchObject({ok:true,analysis:null,coding:null});
  const light = await analysis.enable({source:"codex",selection:"demo",effort:"low"});
  const heavy = await coding.enable({source:"codex",model:"coding",allowFix:false});
  const info = await cli(["status"]);
  expect(info).toMatchObject({analysis:{model:"demo",effort:"low"},coding:{model:"coding",allowFix:false}});
  const descriptor = join(home,".hcode-gworkloop","endpoint.json");
  expect(statSync(descriptor).mode & 0o777).toBe(0o600);
  for (const secret of [light.token,heavy.token,light.socket,heavy.socket]) {
    expect(JSON.stringify(info)+readFileSync(descriptor,"utf8")).not.toContain(secret);
  }
  expect(await cli(["inference","status"])).toMatchObject({revision:light.revision});
  expect(await cli(["inference","status"],undefined,{GWORKLOOP_HCODE_TOKEN:"wrong"})).toMatchObject({ok:false});
  analysis.revoke();
  expect(await cli(["inference","status"])).toMatchObject({ok:false});
  expect(await cli(["investigation","status"])).toMatchObject({revision:heavy.revision});
  await analysis.enable({source:"codex",selection:"demo"});
  expect((await cli(["inference","status"])).revision).not.toBe(light.revision);
  chmodSync(descriptor,0o644);
  expect(await cli(["status"])).toMatchObject({ok:false});
},15000);

it("修复须独立启用且逐次审批，拒绝后不执行，普通只读不弹窗",async()=>{
  const {home,coding,cli,run,approve}=await setup();
  const enable = (allowFix:boolean)=>coding.enable({source:"codex",model:"demo",allowFix});
  const send = (revision:string,policy="fix_ready")=>cli(["investigation","send"],{
    revision,policy,requestId:randomUUID(),projectPath:home,text:"合成测试",
  });
  const first = await enable(false);
  expect(await send(first.revision)).toMatchObject({ok:false,code:"unauthorized"});
  expect(await send(first.revision,"diagnose_first")).toMatchObject({ok:true});
  expect(approve).not.toHaveBeenCalled();
  const second = await enable(true);
  const denied = await send(second.revision);
  expect(await cli(["investigation","get"],{requestId:denied.requestId,revision:second.revision,projectPath:home}))
    .toMatchObject({state:"cancelled"});
  expect(run).toHaveBeenCalledTimes(1);
  approve.mockResolvedValueOnce(true);
  expect(await send(second.revision)).toMatchObject({ok:true});
  expect(run).toHaveBeenCalledTimes(2);
  expect(approve).toHaveBeenCalledTimes(2);
},15000);

it("等待批准期间移除项目会中断审批，迟到的同意不生效且不阻塞其他任务", async () => {
  const { home, coding, cli, run, approve } = await setup();
  const { revision } = await coding.enable({ source: "codex", model: "demo", allowFix: true });
  const send = (policy:string) => cli(["investigation","send"], {
    revision, policy, requestId:randomUUID(), projectPath:home, text:"合成测试",
  });
  approve.mockImplementationOnce((_path,_text,signal) => new Promise(resolve => {
    signal.addEventListener("abort", () => resolve(true), { once:true });
  }));
  expect(await send("fix_ready")).toMatchObject({state:"running"});
  coding.revoke(home);
  await Promise.resolve();
  expect(run).not.toHaveBeenCalled();
  expect(await send("diagnose_first")).toMatchObject({ok:true});
  expect(run).toHaveBeenCalledTimes(1);
});

it("本机命令仅在调用方要求时透传缓存明细，两种回执都只调用一次",async()=>{
  const {home,analysis,cli} = await setup();
  const result = {category:"bug",candidate:true,needsReply:true,evidenceIds:["m1"]};
  const frames = [
    {type:"item.completed",item:{type:"agent_message",text:JSON.stringify(result)}},
    {type:"turn.completed",usage:{input_tokens:120,output_tokens:8,cached_input_tokens:96}},
  ];
  const lines = frames.map(frame=>JSON.stringify(frame)).join("\n");
  const marker = join(home,"calls");
  writeFileSync(join(home,"model"), [
    "#!"+process.execPath, 'const fs=require("node:fs");fs.readFileSync(0);',
    'fs.appendFileSync('+JSON.stringify(marker)+',"1");console.log('+JSON.stringify(lines)+');',
  ].join("\n"),{mode:0o700});
  const {revision} = await analysis.enable({source:"codex",selection:"demo"});
  const request = () => ({revision, request:{version:1,requestId:randomUUID(),purpose:"classify",
    schema:"triage-probe.v1",evidence:[{id:"m1",text:"合成"}],maxOutputTokens:256}});
  expect((await cli(["inference","run"],request())).usage).toEqual({input:120,output:8});
  const detailed = await cli(["inference","run"],request(),{HCODE_INFERENCE_USAGE:"cache"});
  expect(detailed.usage).toEqual({input:120,output:8,cachedInput:96});
  expect(readFileSync(marker,"utf8")).toBe("11");
},15000);

it("仅显式协商后返回前文能力，给模型的背景不带原文、标识或自由指令",async()=>{
  const {home,analysis,cli} = await setup();
  const {revision} = await analysis.enable({source:"codex",selection:"demo"});
  const env = {HCODE_INFERENCE_CONTEXT:"1"};
  const status = ["inference","status"];
  expect(await cli(status)).not.toHaveProperty("contextVersion");
  expect(await cli(status,undefined,env)).toMatchObject({contextVersion:1,revision});
  const context = {analyzedCount:2,issue:true,important:false,last:{category:"bug",needsReply:true,candidate:true}};
  const evidence = [{id:"m1",text:"已解决"}];
  const send = (prior:object) => cli(["inference","run"],{revision, request:{
    version:1,requestId:randomUUID(),purpose:"classify",schema:"triage-probe.v1",evidence,context:prior,maxOutputTokens:256}},env);
  const marker = join(home,"input");
  const result = {category:"bug",candidate:false,needsReply:false,evidenceIds:["m1"]};
  const frames = [
    {type:"item.completed",item:{type:"agent_message",text:JSON.stringify(result)}},
    {type:"turn.completed",usage:{input_tokens:10,output_tokens:6}},
  ].map(row=>JSON.stringify(row)).join("\n");
  writeFileSync(join(home,"model"), [
    "#!"+process.execPath,'const fs=require("node:fs");',
    'fs.writeFileSync('+JSON.stringify(marker)+',fs.readFileSync(0),{flag:"wx"});console.log('+JSON.stringify(frames)+');',
  ].join("\n"),{mode:0o700});
  for (const invalid of [{...context,text:"旧消息"},{...context,analyzedCount:0},
    {...context,last:{...context.last,evidenceIds:["m1"]}},{...context,issue:"false"}]) {
    expect(await send(invalid)).toMatchObject({ok:false,code:"invalid_request"});
  }
  expect(await send(context)).toMatchObject({ok:true,result});
  const input = readFileSync(marker,"utf8");
  expect(input).toContain("仅作背景");
  expect(JSON.parse(input.trim().split("\n").at(-1)!)).toEqual({context,evidence});
},15000);

it("合批须单独协商并绑定授权，单次调用只接受顺序完整且不串项的引用", async () => {
  const {home,analysis,cli} = await setup();
  const {revision} = await analysis.enable({source:"codex",selection:"demo"});
  const env = {HCODE_INFERENCE_CONTEXT:"1", HCODE_INFERENCE_BATCH:"1"};
  const query = ["inference","status"];
  expect(await cli(query,undefined,{HCODE_INFERENCE_CONTEXT:"1"})).not.toHaveProperty("batchVersion");
  expect(await cli(query,undefined,env)).toMatchObject({batchVersion:1,contextVersion:1});
  const last = {category:"bug",candidate:true,needsReply:true};
  const items = [
    {id:"i1",evidence:[{id:"m1",text:"点击后闪退"}]},
    {id:"i2",evidence:[{id:"m2",text:"仍未恢复"}],context:{analyzedCount:1,important:false,issue:true,last}},
  ] as const;
  const send = (entries:readonly object[],options=env) => cli(["inference","run"],{revision,request:{
    version:1,requestId:randomUUID(),purpose:"classify",schema:"triage-batch.v1",items:entries,maxOutputTokens:256}},options);
  const marker = join(home,"calls");
  const result = [{id:"i1",...last,evidenceIds:["m1"]},{id:"i2",...last,evidenceIds:["m2"]}];
  function answer(value:object) {
    const frames = [
      {type:"item.completed",item:{type:"agent_message",text:JSON.stringify(value)}},
      {type:"turn.completed",usage:{input_tokens:80,output_tokens:26}},
    ].map(row=>JSON.stringify(row)).join("\n");
    writeFileSync(join(home,"model"), [
      "#!"+process.execPath,'const fs=require("node:fs");',
      'const input=fs.readFileSync(0,"utf8").trim().split("\\n").at(-1);',
      'fs.appendFileSync('+JSON.stringify(marker)+',input+"\\n");console.log('+JSON.stringify(frames)+');',
    ].join("\n"),{mode:0o700});
  }
  answer(result);
  expect(await send(items,{...env,HCODE_INFERENCE_BATCH:"0"})).toMatchObject({code:"invalid_request"});
  expect(await send([items[0],{...items[1],evidence:items[0].evidence}])).toMatchObject({code:"invalid_request"});
  expect(await send(items)).toMatchObject({ok:true,result,usage:{input:80,output:26}});
  expect(JSON.parse(readFileSync(marker,"utf8").trim())).toEqual({items});
  for (const invalid of [result.slice(1),result.toReversed(),[result[0],{...result[1],evidenceIds:["m1"]}]]) {
    answer(invalid);
    expect(await send(items)).toMatchObject({code:"invalid_response"});
  }
  expect(readFileSync(marker,"utf8").trim().split("\n")).toHaveLength(4);
},15000);

it("仅按需返回手动项目名和目录，跳转只能指向原授权原目录的已登记回执",async()=>{
  const {home,coding,cli,run,catalog,focus}=await setup();
  await cli(["status"]);
  expect(catalog).not.toHaveBeenCalled();
  expect(await cli(["projects","list"])).toEqual({ok:true,version:1,projects:[
    {name:home.split("/").at(-1),directory:home},{name:"界面 项目",directory:join(home,"界面 项目")},
  ]});
  catalog.mockReturnValueOnce([]);
  expect((await cli(["projects","list"])).projects).toEqual([]);
  catalog.mockReturnValueOnce(Array.from({length: 1000},(_,index)=>join(home,"folder"+index,"x".repeat(70))));
  expect(await cli(["projects","list"])).toMatchObject({ok:false,code:"unavailable"});
  expect(run).not.toHaveBeenCalled();
  const {revision}=await coding.enable({source:"codex",model:"demo",allowFix:false});
  const target={revision,projectPath:home,requestId:randomUUID()};
  const open=(patch:object={})=>cli(["investigation","open"],{...target,sessionId:"native",...patch});
  expect((await open()).ok).toBe(false);
  expect((await cli(["investigation","send"],{...target,policy:"diagnose_first",text:"测试"})).ok).toBe(true);
  for(const patch of [{sessionId:"other"},{projectPath:"/tmp"},{requestId:randomUUID()},{revision:"old"},{text:"extra"}]){
    expect((await open(patch)).ok).toBe(false);
  }
  expect(focus).not.toHaveBeenCalled();
  expect(await open()).toEqual({ok:true,version:1,opened:true});
  expect(focus).toHaveBeenCalledWith({projectPath:home,sessionId:"native",agent:"codex"});
  coding.revoke(home);
  expect((await open()).ok).toBe(false);
  expect(focus).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledTimes(1);
},15000);
