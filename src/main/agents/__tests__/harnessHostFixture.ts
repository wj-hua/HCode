// 只在临时 HOME 下安装测试插件，模型流量使用本机回环端口，不读取桌面端配置。
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";

export const cli = "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh";

/** 与实际安装共用插件清单和补丁。仅向临时 web 配置离线安装，不继承用户凭据。 */
export function prepareHost(root: string) {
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

export async function mockModel(root: string, respond: (requests: string[]) => object) {
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    requests.push(text);
    const delta = respond(requests);
    const tool = "tool_calls" in delta;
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
  return { server, requests, patch, baseURL: "http://127.0.0.1:" + address.port + "/v1" };
}
