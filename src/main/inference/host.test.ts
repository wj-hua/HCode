// 在工作树内启动真实 Unix socket，模型流和渠道均用替身，CLI 子进程不继承用户环境。
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveChannel } from "../agents/api/channels.js";
import { listenPrivate } from "./socket.js";
import { InferenceHost } from "./host.js";

const channel = {
  id: "local", name: "模拟", protocol: "chat" as const, baseURL: "https://fake.invalid",
  models: ["org/test", "second", "fixed"], efforts: ["high"], apiKey: randomUUID(),
  options: [{ id: "org/test", efforts: ["low"] }, { id: "fixed", efforts: [] }],
};
const store = { resolve: (selection: string) => resolveChannel([channel], selection) };
const host = new InferenceHost(store, process.cwd());
const grant = () => host.enable({ source: "api", selection: "local/org/test" });
type Grant = Awaited<ReturnType<typeof grant>>;
const probe = () => ({
  version: 1, requestId: randomUUID(), purpose: "classify", schema: "triage-probe.v1",
  evidence: [{ id: "m1", text: "点击保存崩溃" }, { id: "m2", text: "重试仍然崩溃" }], maxOutputTokens: 256,
});
const result = { category: "bug", needsReply: true, candidate: true, evidenceIds: ["m1", "m2"] };

function stream(value: unknown = result, finished = true) {
  const frame = { id: "chatcmpl-1", created: 1, model: "org/test" };
  const frames: unknown[] = [{ ...frame, choices: [{ index: 0, delta: { content: JSON.stringify(value) }, finish_reason: null }] }];
  if (finished) frames.push({ ...frame, choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 8, completion_tokens: 9, total_tokens: 17 } });
  return new Response(frames.map(item => "data: " + JSON.stringify(item) + "\n\n").join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

function cli(auth: Grant, op: string, input?: unknown) {
  const child = spawn(process.execPath, ["scripts/hcode.mjs", "inference", op, "--profile", "gworkloop", "--json"], {
    env: { GWORKLOOP_HCODE_SOCKET: auth.socket, GWORKLOOP_HCODE_TOKEN: auth.token },
  });
  child.stdin.end(input ? JSON.stringify(input) : "");
  let output = "";
  let error = "";
  child.stdout.on("data", chunk => output += chunk);
  child.stderr.on("data", chunk => error += chunk);
  return new Promise<unknown>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => {
      try {
        expect(error).toBe("");
        expect(output.includes(auth.token) || output.includes(channel.apiKey)).toBe(false);
        const reply = JSON.parse(output);
        expect(code).toBe(reply.ok ? 0 : 1);
        resolve(reply);
      } catch (reason) { reject(reason); }
    });
  });
}

function run(auth: Grant, request = probe()) {
  return { version: 1, token: auth.token, op: "run", profile: "gworkloop", revision: auth.revision, request };
}

function send(auth: Grant, body: unknown) {
  const socket = createConnection(auth.socket);
  socket.write(Buffer.isBuffer(body) ? body : JSON.stringify(body) + "\n");
  let response = "";
  socket.on("data", chunk => response += chunk);
  const reply = new Promise<unknown>((resolve, reject) => {
    socket.on("error", reject);
    socket.on("end", () => resolve(response ? JSON.parse(response) : null));
  });
  return { socket, reply };
}

const failure = (code: string) => ({ ok: false, version: 1, code });
beforeEach(() => {
  // 即使拒绝路径回归，也不能让测试向外发出真实请求。
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("未设置模拟流")));
});
afterEach(() => {
  host.revoke();
  vi.unstubAllGlobals();
});

it("默认关闭，授权仅展示指定模型，CLI 绑定版本、拒绝伪造并防重复", async () => {
  expect(host.status()).toBeNull();
  const service = vi.fn(async (_url: string, _init: RequestInit) => stream());
  vi.stubGlobal("fetch", service);
  const auth = await grant();
  expect(statSync(dirname(auth.socket)).mode & 0o777).toBe(0o700);
  expect(statSync(auth.socket).mode & 0o777).toBe(0o600);
  expect(auth.token.length).toBeGreaterThanOrEqual(43);
  expect(auth.token === channel.apiKey).toBe(false);
  const status = { ok: true, version: 1, profile: "gworkloop", revision: auth.revision, model: "org/test", purpose: "classify", remaining: null };
  expect(await cli(auth, "status")).toEqual(status);
  expect(await cli(auth, "models")).toEqual(status);
  expect(await cli({ ...auth, token: randomUUID() }, "status")).toEqual(failure("unauthorized"));
  expect(await cli(auth, "run", { ...probe(), prompt: "任意" })).toEqual(failure("invalid_request"));
  const request = probe();
  expect(await cli(auth, "run", request)).toEqual({
    ok: true, version: 1, revision: auth.revision, model: "org/test", requestId: request.requestId,
    result, usage: { input: 8, output: 9 }, elapsedMs: expect.any(Number),
  });
  expect(await cli(auth, "run", request)).toEqual(failure("duplicate"));

  expect(service).toHaveBeenCalledTimes(1);
  const body = JSON.parse(String(service.mock.calls[0]![1].body));
  expect(body.tools).toBeUndefined();
  expect(body.reasoning_effort).toBeUndefined();
  expect(body.store).toBe(false);
  expect(body.max_tokens ?? body.max_completion_tokens).toBe(256);
  expect(body.messages.map((message: { role: string }) => message.role)).toEqual(["system", "user"]);
  host.revoke();
  expect(existsSync(auth.socket)).toBe(false);
  expect(await cli(auth, "status")).toEqual(failure("unavailable"));
});

it("API 依据模型级覆盖选择推理强度，socket 不能读取或改写桌面档位", async () => {
  const service = vi.fn(async (_url: string, _init: RequestInit) => stream());
  vi.stubGlobal("fetch", service);
  const config = { source: "api", selection: "local/org/test" };
  await expect(host.enable({ ...config, effort: "high" })).rejects.toThrow();
  await expect(host.enable({ ...config, selection: "local/fixed", effort: "high" })).rejects.toThrow();
  const auth = await host.enable({ ...config, effort: "low" });
  expect(host.status()?.effort).toBe("low");
  const status = await cli(auth, "status");
  expect(status).toMatchObject({ ok: true, model: "org/test" });
  expect(status).not.toHaveProperty("effort");
  const envelope = run(auth);
  expect(await send(auth, { ...envelope, effort: "high" }).reply).toEqual(failure("invalid_request"));
  expect(await send(auth, { ...envelope, request: { ...envelope.request, effort: "high" } }).reply).toEqual(failure("invalid_request"));
  expect(await send(auth, envelope).reply).toMatchObject({ ok: true, result });
  expect(service).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(service.mock.calls[0]![1].body))).toMatchObject({ reasoning_effort: "low", store: false });
  const next = await host.enable({ ...config, selection: "local/second", effort: "high" });
  expect(next.effort).toBe("high");
});

it("已启用的 API 模型撤下所选档位后不再发送", async () => {
  const auth = await host.enable({ source: "api", selection: "local/org/test", effort: "low" });
  const resolver = vi.spyOn(store, "resolve").mockReturnValueOnce({ channel: { ...channel, options: [] }, model: "org/test" });
  try {
    expect(await send(auth, run(auth)).reply).toEqual(failure("unavailable"));
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    resolver.mockRestore();
  }
});

it("超过旧上限仍可调用，重放首个请求依然被拒绝", async () => {
  const service = vi.fn(async () => stream());
  vi.stubGlobal("fetch", service);
  const auth = await grant();
  const first = run(auth);
  for (let index = 0; index < 101; index++) {
    expect(await send(auth, index ? run(auth) : first).reply).toMatchObject({ok:true});
  }
  expect(await send(auth, first).reply).toEqual(failure("duplicate"));
  expect(service).toHaveBeenCalledTimes(101);
  expect(host.status()).not.toHaveProperty("remaining");
});

it("严格检查帧、协议、证据和版本，无效请求不会调用模型", async () => {
  const auth = await grant();
  const request = probe();
  for (const invalid of [
    { ...run(auth), tools: [] }, { ...run(auth), profile: "other" }, { ...run(auth), version: 2 },
    run(auth, { ...request, evidence: [] }), run(auth, { ...request, evidence: [...request.evidence, ...request.evidence] }),
    run(auth, { ...request, evidence: [{ id: "m21", text: "a" }] }),
    run(auth, { ...request, evidence: [{ id: "m1", text: " " }] }),
    run(auth, { ...request, evidence: [{ id: "m1", text: "a".repeat(2001) }] }),
    run(auth, { ...request, evidence: Array.from({ length: 7 }, (_, index) => ({ id: "m" + (index+1), text: "a".repeat(2000) })) }),
    run(auth, { ...request, maxOutputTokens: 257 }), Buffer.from([255, 10]), Buffer.alloc(65537),
    Buffer.from(JSON.stringify(run(auth)) + "\n{}\n"),
  ]) expect(await send(auth, invalid).reply).toEqual(failure("invalid_request"));
  expect(await send(auth, { ...run(auth), revision: "old" }).reply).toEqual(failure("unauthorized"));
  expect(host.status()?.revision).toBe(auth.revision);
});

it("流中断、额外字段、证据乱序或越界均不交付正文", async () => {
  const auth = await grant();
  vi.stubGlobal("fetch", async () => stream(result, false));
  expect(await send(auth, run(auth)).reply).toEqual(failure("invalid_response"));
  for (const invalid of [{ ...result, extra: channel.apiKey }, ...[[], ["m3"], ["m2", "m1"], ["m1", "m1"]].map(evidenceIds => ({ ...result, evidenceIds }))]) {
    vi.stubGlobal("fetch", async () => stream(invalid));
    expect(await send(auth, run(auth)).reply).toEqual(failure("invalid_response"));
  }
  vi.stubGlobal("fetch", async () => new Response(channel.apiKey, { status: 401 }));
  expect(await send(auth, run(auth)).reply).toEqual(failure("unavailable"));
  expect(host.status()?.revision).toBe(auth.revision);
});

it("并发受限，切换时取消在途请求并作废旧令牌，客户端断开中止上游", async () => {
  let signal: AbortSignal | undefined;
  let finish!: (response: Response) => void;
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    signal = init.signal!;
    return new Promise<Response>(resolve => { finish = resolve; });
  });
  const auth = await grant();
  const first = run(auth);
  const pending = send(auth, first);
  await vi.waitFor(() => expect(signal).toBeDefined());
  expect(await send(auth, first).reply).toEqual(failure("duplicate"));
  expect(await send(auth, run(auth)).reply).toEqual(failure("busy"));
  const next = await host.enable({ source: "api", selection: "local/second" });
  expect(signal?.aborted).toBe(true);
  finish(stream());
  expect(await pending.reply).toEqual(failure("cancelled"));
  expect(await send(next, run(auth)).reply).toEqual(failure("unauthorized"));
  expect(await send(next, { ...run(next), revision: auth.revision }).reply).toEqual(failure("unauthorized"));
  const disconnected = send(next, run(next));
  await vi.waitFor(() => expect(signal?.aborted).toBe(false));
  disconnected.socket.destroy();
  await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  finish(stream());
});

it("启用参数、并发撤销与渠道切换都不遗留授权", async () => {
  await expect(host.enable({ source:"api", selection:"local/org/test", limit: 1 })).rejects.toThrow();
  await expect(host.enable({ source:"other", selection:"local/org/test" })).rejects.toThrow();
  await expect(host.enable({ source:"api", selection: "local/not-found" })).rejects.toThrow();
  const pending = grant();
  host.revoke();
  await expect(pending).rejects.toThrow();
  expect(host.status()).toBeNull();
  const auth = await grant();
  expect(host.status()).not.toHaveProperty("token");
  host.revoke("unrelated");
  expect(host.status()?.revision).toBe(auth.revision);
  host.revoke("local");
  expect(host.status()).toBeNull();
  expect(existsSync(dirname(auth.socket))).toBe(false);
});

it("绝对超时后中止模型，不交付已生成的内容", async () => {
  const auth = await grant();
  const started = Promise.withResolvers<AbortSignal>();
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const signal = init.signal!;
    started.resolve(signal);
    return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(new Error("终止"))));
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const pending = send(auth, run(auth));
    const signal = await started.promise;
    vi.advanceTimersByTime(60_000);
    expect(await pending.reply).toEqual(failure("timeout"));
    expect(signal.aborted).toBe(true);
    expect(host.status()?.revision).toBe(auth.revision);
  } finally {
    vi.useRealTimers();
  }
});

it("CLI 不信任服务端附加字段、过期结果或未引用本次证据的结果", async () => {
  const auth = await grant();
  const request = probe();
  const status = { ok: true, version: 1, profile: "gworkloop", revision: auth.revision, model: "org/test", purpose: "classify", remaining: null };
  const success = { ok: true, version: 1, requestId: request.requestId, revision: auth.revision, model: "org/test", result, usage: null, elapsedMs: 1 };
  let response: object = { ...status, private: channel.apiKey };
  const fake = await listenPrivate(process.cwd(), async input => {
    if ((input as { op: string }).op === "status") return status;
    return response;
  }, () => { throw new Error("模拟服务失败"); });
  const client = { ...auth, socket: fake.socket };
  try {
    expect(await cli(client, "models")).toEqual(failure("invalid_response"));
    for (const invalid of [
      { ...success, revision: "old" }, { ...success, requestId: randomUUID() }, { ...success, model: "other" },
      { ...success, result: { ...result, evidenceIds: ["m3"] } }, { ...success, raw: channel.apiKey },
    ]) {
      response = invalid;
      expect(await cli(client, "run", request)).toEqual(failure("invalid_response"));
    }
  } finally {
    fake.close();
  }
});

it("分块解码允许非连续证据 ID 和中文，拒绝无效请求类型和附加字段", async () => {
  const auth = await grant();
  const request = probe();
  const service = vi.fn(async () => stream({ ...result, evidenceIds: ["m20", "m1"] }));
  vi.stubGlobal("fetch", service);
  for (const patch of [
    { requestId: "bad" }, { purpose: "summarize" }, { schema: "free" }, { version: 2 },
    { evidence: [{ id: "m1", text: "内容", source: "other" }] },
  ]) {
    expect(await send(auth, { ...run(auth), request: { ...request, ...patch } }).reply).toEqual(failure("invalid_request"));
  }
  const valid = { ...request, evidence: [{ id: "m20", text: "故障" }, { id: "m1", text: "还有" }] };
  const frame = Buffer.from(JSON.stringify(run(auth, valid)) + "\n");
  const split = frame.indexOf("故") + 1;
  const pending = send(auth, frame.subarray(0, split));
  pending.socket.write(frame.subarray(split));
  expect(await pending.reply).toMatchObject({ ok: true, result: { evidenceIds: ["m20", "m1"] } });
  expect(service).toHaveBeenCalledTimes(1);
});

it("CLI 不能把任意操作映射为推理，异常帧和中断不能泄露响应", async () => {
  const auth = await grant();
  expect(await cli(auth, "prompt")).toEqual(failure("invalid_request"));
  expect(await cli(auth, "run")).toEqual(failure("invalid_request"));
  expect(await cli(auth, "run", { ...probe(), version: 2 })).toEqual(failure("invalid_request"));
  vi.stubGlobal("fetch", async () => stream(result, false));
  expect(await cli(auth, "run", probe())).toEqual(failure("invalid_response"));
  expect(host.status()?.revision).toBe(auth.revision);
});

it("CLI 拒绝把本次凭据交给其他用户可访问的 socket", async () => {
  const auth = await grant();
  chmodSync(auth.socket, 0o660);
  expect(await cli(auth, "status")).toEqual(failure("unauthorized"));
});
