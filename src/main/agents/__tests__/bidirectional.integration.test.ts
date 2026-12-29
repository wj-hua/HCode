// 两种真实 Provider 互派，通过回环模型验证 HCode 委派记录、原生工具、单次审批与结果回传。
import { it, expect, vi } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { cli, prepareHost, mockModel } from "./harnessHostFixture.js";
import { ApiAgent } from "../api/apiAgent.js";
import { ApiHistory } from "../api/history.js";
import { ChannelStore } from "../api/channels.js";
import { HarnessAgent } from "../harness/harnessAgent.js";
import { HarnessBridge } from "../harness/bridge.js";
import { AgentRegistry } from "../registry.js";
import type { AgentEvents, AgentProvider } from "../types.js";
import { AgentInvocationService } from "../../invocations/agentInvocationService.js";
import { InvocationRepository } from "../../invocations/invocationRepository.js";
import { SessionExecutionService } from "../../sessions/sessionExecutionService.js";
import type { AgentInvocation } from "../../../shared/agentInvocation.js";
import type { TurnOutcome } from "../../../shared/collaboration.js";

vi.mock("electron", () => ({ shell: { trashItem: vi.fn() } }));

function call(name: string, args: object) {
  return { role: "assistant", tool_calls: [{ id: crypto.randomUUID(), index: 0, type: "function",
    function: { name, arguments: JSON.stringify(args) } }] };
}

// 不假定子任务先于等待请求完成，严格按当前请求的模型和已收到的工具结果决定下一步。
function reply(requests: string[]) {
  const request = JSON.parse(requests.at(-1)!);
  const harness = request.model === "flash";
  const child = !request.tools?.some((tool: { function: { name: string } }) => tool.function.name === "hcode_call_agent");
  const results = request.messages.filter((message: {role: string}) => message.role === "tool");
  if (child) {
    if (JSON.stringify(results).includes("用户拒绝本次操作")) return { role: "assistant", content: "API_DENIED" };
    if (results.length) return { role: "assistant", content: harness ? "DSH_RESULT" : "API_RESULT" };
    if (harness) return call("bash", { command: "cat sample.txt", description: "Read the isolated sample" });
    return call("write_file", { path: "sample.txt", expectedHash: null, content: "TEST_SAMPLE" });
  }
  if (!results.length) return call("hcode_call_agent", {
    agent: harness ? "api" : "dsh", model: harness ? "local/custom" : "mock/flash", mode: "execute", prompt: "操作测试文件",
  });
  const id = JSON.stringify(results[0]).match(/[a-f0-9-]{36}/g)?.find((value: string) => value !== results[0].tool_call_id);
  if (results.length === 1 && id) return call("hcode_await_agent_result", { id });
  return { role: "assistant", content: "PARENT_DONE" };
}

function connect(root: string, baseURL: string) {
  const records: AgentInvocation[] = [];
  const outcomes: TurnOutcome[] = [];
  const store = new ChannelStore(join(root, "config"), {
    isEncryptionAvailable: () => true, encryptString: text => Buffer.from(text), decryptString: value => value.toString(),
  });
  store.save({ id: "local", name: "测试", protocol: "chat", models: ["custom"], efforts: [], baseURL, apiKey: crypto.randomUUID() });
  const events: AgentEvents = {
    rows: vi.fn(), commands: vi.fn(), permissionResolved: vi.fn(), quotaStale: vi.fn(), indexChanged: vi.fn(), permission: vi.fn(),
    state: state => { if (state.sessionId) execution.observeIdentity(state.sessionKey, state.agent, state.sessionId); },
    turnOutcome: outcome => { outcomes.push(outcome); execution.acceptOutcome(outcome); },
  };
  const api = new ApiAgent(events, store, new ApiHistory(join(root, "history")));
  const dsh = new HarnessAgent(events, new HarnessBridge(join(root, "dsh", "hcode")));
  const offline = { getStatus: async () => ({ found: false }), hasSession: () => false, dispose: vi.fn() } as unknown as AgentProvider;
  const agents = new AgentRegistry({ api, dsh, claude: offline, codex: offline, agy: offline });
  const execution: SessionExecutionService = new SessionExecutionService({
    ordinaryTools: (params, turnId, signal) => service.tools(params, turnId, signal),
    prepare: async params => params, send: params => agents.send(params), failedToSend: vi.fn(), finishedSending: vi.fn(),
    interrupt: async key => { await agents.bySessionKey(key)?.interrupt(key); },
  });
  const service = new AgentInvocationService(new InvocationRepository(join(root, "records")), execution,
    record => records.push(record), () => "", agents, () => ({ api: "workspace-write", dsh: "harness" }));
  return { service, execution, api, dsh, records, outcomes, events, dispose() { service.dispose(); execution.dispose(); agents.dispose(); } };
}

it.skipIf(!existsSync(cli) || !process.env.HCODE_TEST_DSH).each(["allow", "deny"] as const)(
  "Harness 委派 API 写入时审批 %s，只有批准后才能反向委派读取", async decision => {
  const root = mkdtempSync("/private/tmp/hcode-two-way-");
  const projectPath = join(root, "project");
  mkdirSync(projectPath);
  const { server, requests, patch, baseURL } = await mockModel(root, reply);
  const data = connect(root, baseURL);
  try {
    const host = spawn(cli, ["web", "--patch", patch, "--no-open", "--host", "127.0.0.1", "--port", "0"], {
      cwd: projectPath, env: prepareHost(root), stdio: "ignore",
    });
    try {
      await vi.waitFor(async () => expect(await data.dsh.getStatus()).toMatchObject({ harnessDelegation: true }), { timeout: 10000 });
      // 同一条带图的主消息应保留预览，同时 API 子任务只收到明确委派的文本。
      const image = { name: "parent.png", mimeType: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
      await data.execution.send({ agent: "dsh", model: "mock/flash", sessionKey: "harness-root",
        permissionMode: "harness", text: "委派写入", projectPath, images: [image] });
      await vi.waitFor(() => expect(data.events.permission).toHaveBeenCalledOnce(), { timeout: 8000 });
      const approval = vi.mocked(data.events.permission).mock.calls[0]![0];
      expect(data.service.permissionDelegation(approval.sessionKey)?.source.sessionKey).toBe("harness-root");
      expect(existsSync(join(projectPath, "sample.txt"))).toBe(false);
      expect(data.dsh.liveRows("harness-root")).toContainEqual(expect.objectContaining({
        kind: "userInput", attachments: [expect.objectContaining({ fileName: image.name })],
      }));
      const childRequest = requests.find(body => JSON.parse(body).model === "custom");
      expect(childRequest).toContain("操作测试文件");
      expect(childRequest).not.toMatch(/parent\.png|data:image|image_url/);
      expect(data.api.respondPermission(approval.interactionId, { decision })).toBe(true);
      await vi.waitFor(() => expect(data.outcomes).toHaveLength(2), { timeout: 8000 });
      expect(data.events.permission).toHaveBeenCalledOnce();
      if (decision === "deny") {
        expect(existsSync(join(projectPath, "sample.txt"))).toBe(false);
        expect(requests.at(-1)).toContain("API_DENIED");
        return;
      }
      expect(readFileSync(join(projectPath, "sample.txt"), "utf8")).toBe("TEST_SAMPLE");
      expect(requests.at(-1)).toContain("API_RESULT");
      await data.execution.send({ agent: "api", model: "local/custom", sessionKey: "api-root", permissionMode: "full-access", text: "委派读取", projectPath });
      await vi.waitFor(() => expect(data.outcomes).toHaveLength(4), { timeout: 8000 });
      expect(requests.at(-1)).toContain("DSH_RESULT");
      expect(requests.some(body => body.includes("TEST_SAMPLE") && JSON.parse(body).model === "flash")).toBe(true);
      expect(data.records.filter(record => record.status === "succeeded").map(record => record.input.agent)).toEqual(["api", "dsh"]);
    } finally {
      if (host.exitCode === null && host.signalCode === null) {
        const exit = once(host, "exit");
        host.kill();
        await exit;
      }
    }
  } finally {
    data.dispose();
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 40000);
