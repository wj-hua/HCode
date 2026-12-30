# GWorkLoop 排查会话（v1）

这条通道让 GWorkLoop 在用户选定的一个项目里发起、续接和回查 HCode 原生 Codex 会话。它与[一次性分类推理](./gworkloop-inference.md)及远程操控使用各自的授权，令牌不能互换。

## 在桌面授权

打开「偏好设置 → 模型与 CLI → Codex → GWorkLoop 排查会话授权」，选择一个已添加且目录仍存在的项目，点击「启用排查会话」。默认只允许只读排查，需要修复时另外勾选「同时允许修复」。同一时间只有一份授权，更换项目要先撤销。

启用后页面显示 Socket 路径，令牌点击「查看本次令牌」后可见，离开页面便无法再次查看。令牌、请求回执和可续接会话只存在于主进程内存。撤销、重新授权、在 HCode 移除该项目或退出应用后，令牌立即失效，运行中的回合会收到中断请求。

在启动 GWorkLoop 的受控环境中分别设置 `GWORKLOOP_SESSION_SOCKET` 与 `GWORKLOOP_SESSION_TOKEN`。分类推理继续使用独立的 `GWORKLOOP_HCODE_SOCKET` 与 `GWORKLOOP_HCODE_TOKEN`。请勿把令牌粘贴进命令行、项目文件或聊天。重新授权后需要更新环境并重启 GWorkLoop。

## 协议

每个连接一次请求、一次响应，均为单行 UTF-8 JSON 加 LF，含 LF 最多 65536 字节。请求发出后保持双向连接，不要半关闭写端，读到 LF 和连接关闭为止。目录权限 0700，socket 权限 0600。字段严格匹配，多余字段会被拒绝。

```ts
type Base = { version: 1; token: string }
type Scope = Base & { revision: string; projectPath: string; requestId: string } // requestId 为 UUID

type Status = Base & { op: "status" }
type Send = Scope & {
  op: "send"; policy: "diagnose_first" | "fix_ready"; text: string; resumeSessionId?: string
}
type Get = Scope & { op: "get" } // requestId 为原 send 的 UUID

type StatusReply = { ok: true; version: 1; revision: string; projectPath: string; allowFix: boolean }
type TurnReply = {
  ok: true; version: 1; requestId: string; revision: string; projectPath: string
  state: "running" | "succeeded" | "failed" | "cancelled" | "unknown"
  sessionId: string | null; summary: string | null
}
type Failure = { ok: false; version: 1; code: string }
```

`send` 受理后立即返回 `running`，不等待模型。断开连接不会取消回合，用 `get` 查询进展，`get` 不会重新派发。协议没有取消操作，用户在 HCode 会话中停止或撤销授权。

`sessionId` 是 Codex 原生会话 ID，建立会话后才有值，可用于 `hcode://open-session?agent=codex&session=<id>`。`summary` 只在 `succeeded` 时提供，取最终答复的前 2000 个 UTF-16 单元，答复为空时是 null。

| 状态 | 含义 |
| --- | --- |
| `running` | 正在启动、执行或等待用户在 HCode 审批 |
| `succeeded` | 收到 Codex 正常结束的原生终态。只表示回合完成，不代表问题已修复 |
| `failed` | 任务发送前失败，或 Codex 明确报告失败 |
| `cancelled` | 发送前已取消，或 Codex 确认中断 |
| `unknown` | 任务可能已开始，但没有可信终态，例如 app-server 退出或请求超时。请在 HCode 核对，不要自动重发 |

| 错误码 | 触发条件 |
| --- | --- |
| `invalid_request` | 帧、版本、字段或文本不合规，包括空文本、NUL、`/review`、`/compact` 和 Codex 异步答复信封 |
| `unauthorized` | 令牌、revision 或项目不符，或未允许修复时请求 `fix_ready`。授权撤销时尚未完成的连接也返回此码 |
| `duplicate` | 该 `requestId` 已受理过，用 `get` 查询。UUID 不区分大小写 |
| `busy` | 本授权已有回合在运行，或要续接的会话正被用户或协作占用 |
| `not_found` | `get` 的请求不存在，或续接的会话不是本次授权内成功过的 |
| `conflict` | 续接时的策略与原会话不同 |
| `unavailable` | 项目已移除、目录不存在、主窗口已关闭、连接超过 60 秒，或宿主内部错误 |

GWorkLoop 对 `busy`、`invalid_request`、`conflict` 允许重新预览并手动确认。`duplicate` 指向先前已受理的请求，应按原请求号用 `get` 回查。连接中断、撤权、未查到回执或旧 socket 消失时均保留未决状态，不能据此判定任务未执行或自动重发。

## 权限

| 策略 | Codex 设置 | 审批 |
| --- | --- | --- |
| `diagnose_first` | `read-only` 沙箱，禁用网络 | 提权请求由 HCode 直接拒绝，Codex 的提问仍交给用户 |
| `fix_ready` | `untrusted` 审批，工作区可写沙箱 | 首次请求审批时自动打开该会话标签，由用户逐条决定，没有自动批准 |

每个回合都重新指定沙箱，用户在同一会话改过权限也不影响后续排查。新会话使用设置中的 Codex 默认模型，续接沿用原线程模型。这些回合不注册 HCode 委派和记忆工具，会话由此创建后也不能补加，需要时请新建普通会话。

沙箱约束 Codex 的命令和文件修改。用户在 Codex 中自行配置的 MCP 服务器是独立进程，不受该沙箱限制。

## 隔离测试

```zsh
pnpm exec vitest run src/main/investigations
```

[host.test.ts](../src/main/investigations/host.test.ts) 使用临时目录、真实 Unix socket、执行锁和 Codex 会话实现，仅模拟 app-server 传输，不启动 CLI 或模型。
