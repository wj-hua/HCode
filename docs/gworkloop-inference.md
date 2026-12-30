# GWorkLoop 一次性分类推理（v1）

## 在桌面授权

打开「偏好设置 → 模型与 CLI → 自定义 API → GWorkLoop 推理授权」。没有渠道时先点「管理模型提供商」。选择已保存的渠道与实际模型 ID，设置本次次数（默认 5，范围 1–100），点击「启用分类推理」。启动 HCode 时默认关闭，只有显式启用后才创建专用目录（0700）及 Unix socket（0600），不监听 TCP。

令牌持有者可以用该模型分类自己提交的证据，可能产生渠道费用。不会按进程名或自报应用名鉴权。每次启用生成新的 256 位随机令牌，仅在启用后的当前页面可展开查看。令牌不等于 API Key，不能用来读取密钥、查询其他模型、传系统提示词、使用工具或访问项目及历史。只把路径和令牌交给可信的本机进程。避免写入命令历史、配置文件、日志、截图或共享剪贴板。

「刷新状态」可查剩余次数。切换前点「撤销授权」，再选新模型并启用。撤销、重新授权、保存当前渠道、退出 HCode 都会使旧令牌和版本失效并中止在途推理。离开设置页会隐藏令牌，授权仍有效。HCode 不创建会话、不保存输入输出，所选渠道仍会收到证据，数据留存取决于渠道。

## 从仓库运行 CLI

使用已安装项目依赖的 Node 24+。只从进程环境读取 `GWORKLOOP_HCODE_SOCKET` 和 `GWORKLOOP_HCODE_TOKEN`。可在独立的 zsh 子 shell 中交互录入，结束后变量随子 shell 释放。以下示例会实际消耗一次已授权的推理。

```zsh
(
  read -r 'GWORKLOOP_HCODE_SOCKET?Socket 路径：'
  read -rs 'GWORKLOOP_HCODE_TOKEN?本次令牌：'
  print
  export GWORKLOOP_HCODE_SOCKET GWORKLOOP_HCODE_TOKEN
  node scripts/hcode.mjs inference status --profile gworkloop --json
  node scripts/hcode.mjs inference models --profile gworkloop --json
  node scripts/hcode.mjs inference run --profile gworkloop --json <<'JSON'
{"version":1,"requestId":"9e89e644-376d-4b90-a4a0-440d7b91dc99","purpose":"classify","schema":"triage-probe.v1","evidence":[{"id":"m1","text":"点击保存时崩溃"},{"id":"m2","text":"重新打开后仍能复现"}],"maxOutputTokens":256}
JSON
)
```

`run` 只从 stdin 读取一条内层 request，读到 EOF 后先查 status 取得版本，再用新连接提交。每个新请求生成独立 UUID。stdout 仅一行 JSON，成功退出码 0，失败退出码 1。CLI 不自动重试。断开连接会取消推理，已发起的请求不退次数。每次授权最多并发一次，CLI 全程和宿主每个连接分别限时 60 秒。

## 直接对接 Unix socket

每连接一个请求、一个响应，均为单行 UTF-8 JSON 加 LF，含 LF 最多 65536 字节。发送后保持双向连接，不能半关闭写端。收到完整响应后由宿主关闭。字段严格匹配，以下对象用 TypeScript 表示。

```ts
type Query = { version: 1; op: "status" | "models"; token: string }
type Status = {
  ok: true; version: 1; profile: "gworkloop"; revision: string
  model: string; purpose: "classify"; remaining: number
}
type Run = {
  version: 1; op: "run"; token: string; profile: "gworkloop"; revision: string
  request: {
    version: 1; requestId: string; purpose: "classify"; schema: "triage-probe.v1"
    evidence: { id: string; text: string }[]; maxOutputTokens: 256
  }
}
type Success = {
  ok: true; version: 1; requestId: string; revision: string; model: string
  result: {
    category: "bug" | "notice" | "other"; needsReply: boolean
    candidate: boolean; evidenceIds: string[]
  }
  usage: { input: number; output: number } | null; elapsedMs: number
}
type Failure = {
  ok: false; version: 1
  code: "unauthorized" | "invalid_request" | "budget" | "duplicate" | "unavailable"
      | "invalid_response" | "timeout" | "cancelled" | "busy"
}
```

两种查询都只返回当前授权的 Status。Run 原样带回 revision，过期版本或令牌返回 unauthorized，旧 socket 已关闭时客户端返回 unavailable。证据为同一事项的首条消息及后续回复，共 1–20 条，ID 在 m1 至 m20 中唯一，正文非空且每条最多 2000 个 Unicode 码点，总计最多 12000 个。调用方负责按事项分组。固定模板要求忽略跨题信息，问题仍存在且触发线索足够才标为候选。宿主复核完整流、结果字段和引用，引用必须是本次输入 ID 的非空有序子序列。语义判断仍依赖模型。

格式错误、鉴权失败、重复、忙和超额不会触发新推理。模型流异常不交付部分结果。调用方应核对请求 ID、版本、模型和证据引用，遇到不匹配时丢弃结果。

## 隔离测试宿主

从仓库根运行 `pnpm exec vitest run src/main/inference`。见 [host.test.ts](../src/main/inference/host.test.ts) 中的模拟渠道、流、CLI 子进程与真实 Unix 回环。无需启动 Electron 或访问本机渠道。

[host.ts](../src/main/inference/host.ts) 导出 `InferenceHost`。以下示例使用同一测试文件中的 `store`、`stream`、`cli` 和 `probe` 替身与辅助函数。第二参数可指定有写权限的短绝对路径，完整 socket 路径最多 103 字节。不要打印授权返回值。

```ts
it("使用本地模拟渠道", async () => {
  vi.stubGlobal("fetch", async () => stream());
  const isolated = new InferenceHost(store, process.cwd());
  try {
    const grant = await isolated.enable({ selection: "local/org/test", limit: 2 });
    expect(await cli(grant, "run", probe())).toMatchObject({ ok: true });
  } finally {
    isolated.revoke();
  }
});
```

`host.status()` 返回不含令牌的状态或 null。`host.revoke(channelId)` 可按渠道撤销。生产入口仅由桌面主窗口管理授权，预加载没有 run 通道。
