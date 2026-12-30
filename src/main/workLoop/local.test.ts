// 独立目录、真实子进程与 Unix socket。仅执行器使用替身，不读取账号、不发起真实模型调用。
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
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
    codex: { getStatus: async () => ({kind:"codex",found:true,path:"/mock"}), listModels: async () => [
      {value:"demo",label:"demo",efforts:["low"]}] }, claude: {} as never, env: () => ({}),
  });
  const approve = vi.fn(async (_path: string, _text: string, _signal: AbortSignal) => false);
  const run = vi.fn(async () => ({ state: "succeeded" as const, sessionId: "native", sessionKey: "key", summary: "完成" }));
  const coding = new InvestigationHost({ready:()=>true,capabilities:async()=>({}),projectIdentity:()=>home,occupied:()=>false,run},
    "/tmp", approve);
  const {close} = await startLocalCli(home, "test", analysis, coding);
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
  return {home,analysis,coding,cli,approve,run};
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
