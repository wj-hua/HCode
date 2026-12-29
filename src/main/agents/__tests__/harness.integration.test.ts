// 通过本机 Harness 的隔离 Web profile 测试真实插件与 HCode Provider。只启动回环模拟模型。
import { it, expect, vi } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { HarnessAgent } from "../harness/harnessAgent.js";
import { HarnessBridge } from "../harness/bridge.js";
import type { AgentEvents } from "../types.js";
import type { TurnOutcome } from "../../../shared/collaboration.js";
import type { ChatStateEvent } from "../../../shared/types.js";

const cli = "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh";

/** 与实际安装共用插件清单和补丁。仅向临时 web 配置离线安装，不继承用户凭据。 */
function prepareHost(root: string) {
  const env = {
    HOME: root,
    DSH_HOME: join(root, "dsh"),
    DSH_PRIMARY_RUNTIME: "",
    TMPDIR: root,
    USER: "local",
    LANG: "en_US.UTF-8",
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin",
    MOCK_LOCAL: "local-simulator",
    npm_config_offline: "true",
  };
  const filename = execFileSync("npm", ["pack", "--silent", "--ignore-scripts", "--pack-destination", root], {
    cwd: resolve("plugins/hcode-harness"),
    env,
    encoding: "utf8",
    timeout: 10000,
  }).trim();
  execFileSync(cli, ["plugin", "--profile", "web", "add", join(root, filename), "--offline", "--ignore-scripts"], {
    cwd: root,
    env,
    timeout: 15000,
    stdio: "pipe",
  });
  return env;
}

async function mockModel(root: string) {
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    requests.push(text);
    // 0.4 的 job.list 仅包含脱离前台的任务。两个工具分别验证会话事件流和任务流。
    const background = requests.length === 3;
    const tool = requests.length === 1 || background;
    const delta = tool
      ? {
          role: "assistant",
          tool_calls: [
            {
              id: "call_" + requests.length,
              index: 0,
              type: "function",
              function: {
                name: "bash",
                arguments: JSON.stringify({
                  command: background ? "printf TEST_OUTPUT; sleep 1" : "printf FOREGROUND_OUTPUT",
                  ...(background ? { run_in_background: true } : {}),
                  description: "Print output for isolated smoke test",
                }),
              },
            },
          ],
        }
      : { role: "assistant", content: requests.length === 2 ? "first answer" : "second answer" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const [part, reason] of [
      [{ role: "assistant", reasoning_content: "PRIVATE_TEST_MARKER" }, null],
      [delta, null],
      [{}, tool ? "tool_calls" : "stop"],
    ]) {
      res.write(
        "data: " +
          JSON.stringify({
            id: "chatcmpl-test",
            created: 1,
            object: "chat.completion.chunk",
            model: "flash",
            choices: [{ index: 0, delta: part, finish_reason: reason }],
            ...(reason ? { usage: { prompt_tokens: 100, completion_tokens: 15, total_tokens: 115 } } : {}),
          }) +
          "\n\n",
      );
    }
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("无测试端口");
  const patch = join(root, "test.yml");
  writeFileSync(
    patch,
    JSON.stringify([
      { id: "session-title-llm", disabled: true },
      { id: "agent-default-model", config: { provider: "mock", model: "flash" } },
      {
        id: "llm-pi-ai",
        config: {
          providers: {
            mock: {
              api: "openai-completions",
              baseURL: "http://127.0.0.1:" + address.port + "/v1",
              apiKeyEnv: "MOCK_LOCAL",
              models: [{ id: "flash", name: "Flash", contextWindow: 128000, maxTokens: 2048, input: ["text", "image"] }],
            },
          },
        },
      },
    ]),
  );
  return { server, requests, patch };
}
it.skipIf(!existsSync(cli) || !process.env.HCODE_TEST_DSH)(
  "临时 Web 宿主挂载插件、观察工具、重启续聊，同一会话禁止跨项目",
  async () => {
    const root = mkdtempSync("/private/tmp/hcode-dsh-");
    const projectPath = join(root, "work");
    mkdirSync(projectPath);
    const { server, requests, patch } = await mockModel(root);
    const events: TurnOutcome[] = [];
    const states: ChatStateEvent[] = [];
    let id: string | undefined;
    let previousHost: string | undefined;
    try {
      const env = prepareHost(root);
      const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
      const images = ["first.png", "second.png"].map(name => ({ data: png, mimeType: "image/png", name }));
      // 宿主入库时可以把 PNG 规范化为 WebP，预览使用实际存储格式。
      const pictureMessage = expect.objectContaining({
        kind: "userInput", text: "first",
        attachments: images.map(image => expect.objectContaining({
          fileName: image.name, ref: expect.stringMatching(/^data:image\/(png|webp);base64,.+/),
        })),
      });
      const foregroundResult = expect.objectContaining({
        kind: "toolCall",
        input: expect.objectContaining({
          command: "printf FOREGROUND_OUTPUT",
          description: "Print output for isolated smoke test",
        }),
        output: expect.objectContaining({ text: expect.stringContaining("FOREGROUND_OUTPUT") }),
      });
      for (const sessionKey of ["first", "second"]) {
        const host = spawn(cli, ["web", "--patch", patch, "--no-open", "--host", "127.0.0.1", "--port", "0"], {
          cwd: projectPath,
          env,
          stdio: "ignore",
        });
        const phases = new Set<string>();
        const agent = new HarnessAgent(
          {
            rows(key, operations) {
              if (key !== sessionKey) return;
              for (const op of operations) {
                if (op.op !== "upsert" || op.row.kind !== "turnHeader") continue;
                const progress = op.row.chatProgress;
                if (progress?.phase) phases.add(progress.phase);
              }
            },
            indexChanged: vi.fn(),
            commands: vi.fn(),
            permission: vi.fn(),
            permissionResolved: vi.fn(),
            quotaStale: vi.fn(),
            turnOutcome: (event) => events.push(event),
            state: (event) => states.push(event),
          } as AgentEvents,
          new HarnessBridge(join(root, "dsh", "hcode")),
        );
        try {
          const status = await vi.waitFor(async () => {
            const current = await agent.getStatus();
            expect(current).toMatchObject({ found: true, path: expect.stringMatching(/^PID [1-9][0-9]*$/) });
            return current;
          }, { timeout: 10000, interval: 200 });
          expect(status.path).not.toBe(previousHost);
          previousHost = status.path;
          expect((await agent.listModels()).some((item) => item.value === "mock/flash")).toBe(true);
          if (id) {
            await expect(agent.loadSession(id, root)).rejects.toThrow("项目不匹配");
            const target = { sessionId: id, projectPath };
            await expect(agent.attach("observe", target, { defaultPermissionMode: "unknown" })).rejects.toThrow("不支持的 Harness 权限");
            const observer = await agent.attach("observe", target, { defaultPermissionMode: "harness-full" });
            const history = observer.snapshot();
            expect(states.at(-1)).toMatchObject({ state: "idle", sessionKey: "observe", permissionMode: "harness-full" });
            await agent.setPermissionMode("observe", "harness");
            const existing = await agent.attach("observe", target, { defaultPermissionMode: "harness-full" });
            expect(existing.permissionMode).toBe("harness");
            expect(requests).toHaveLength(2);
            expect(history.rows).toContainEqual(foregroundResult);
            expect(history.rows).toContainEqual(pictureMessage);
            agent.closeSession("observe");
            expect(history.rows.some((row) => row.kind === "assistantText" && row.text === "first answer")).toBe(true);
          }
          await agent.send({
            agent: "dsh",
            sessionKey,
            executionTurnId: sessionKey,
            projectPath,
            resumeSessionId: id,
            permissionMode: "harness",
            text: sessionKey,
            images: sessionKey === "first" ? images : undefined,
            model: "mock/flash",
          });
          await vi.waitFor(() => expect(events.at(-1)?.sessionKey).toBe(sessionKey), { timeout: 10000 });
          expect(states.find((state) => state.sessionKey === sessionKey)?.state).toBe("running");
          expect(events.at(-1)?.outcome).toBe("succeeded");
          if (sessionKey === "first") {
            const rows = agent.liveRows(sessionKey);
            expect(rows).toContainEqual(foregroundResult);
            expect(rows).toContainEqual(pictureMessage);
            expect(JSON.stringify(rows)).not.toContain("PRIVATE_TEST_MARKER");
            expect([...phases]).toEqual(expect.arrayContaining(["waiting", "thinking", "preparingTool", "responding"]));
            expect(rows?.[0]).toMatchObject({ kind: "turnHeader", chatProgress: { step: 2, outputTokens: 30 } });
          } else {
            await vi.waitFor(() => {
              const completed = states.some((state) =>
                state.backgroundTaskDetails?.some((job) => job.status === "completed" && job.summary?.includes("TEST_OUTPUT")),
              );
              expect(completed).toBe(true);
            }, { timeout: 5000 });
          }
          const sessions = await agent.listSessions();
          expect(sessions).toHaveLength(1);
          id ??= sessions[0]!.id;
          expect(events.at(-1)?.nativeSessionId).toBe(id);
          expect(events.at(-1)?.text).toBe(sessionKey + " answer");
        } finally {
          agent.dispose();
          if (host.exitCode === null && host.signalCode === null) {
            const exit = once(host, "exit");
            host.kill();
            await exit;
          }
        }
      }
      // 后台任务结束时宿主可主动通知模型，续聊的首个请求发生在该任务创建之前。
      expect(events.map((event) => event.sessionKey)).toEqual(["first", "second"]);
      expect(requests[2]).toContain("first answer");
      expect(requests[1]).toContain("FOREGROUND_OUTPUT");
    } finally {
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
  40000,
);
