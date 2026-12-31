# HCode CLI 排查会话（v1）

本机程序可通过 HCode CLI 发起、续接和回查 HCode 中的 Codex、Claude Code、agy / Gemini 或自定义 API 会话。调用方指定项目目录，无需在 HCode 侧栏登记项目或逐一授权。例如，GWorkLoop 根据事项绑定选择目录。排查不会自动写入侧栏的项目偏好。它与[一次性分类推理](./gworkloop-inference.md)及远程操控使用各自的授权，令牌不能互换。

## 在桌面授权

打开桌面端「偏好设置 → HCode CLI → 能力配置 → 编码重任务」，选择编码来源、模型和推理强度，点击「启用排查会话」。默认只允许只读排查，需要修复时另外勾选「同时允许修复」。更换编码来源、模型或强度前需要先撤销排查授权。

编码任务按来源和模型独立记住手选强度。首次选择模型时，若模型支持 `high`，会预选该档。选择「CLI 默认」或「服务默认」时，HCode 不指定强度并记住这个选择。档位来自 CLI 模型目录或自定义 API 的模型配置。没有可确认的档位时只能使用默认值，已保存的档位失效时需重新选择。启用后的卡片显示本次绑定的强度，新建和续接排查、修复会话时都沿用该设置，外部调用不能覆盖。

桌面端记住编码来源和各工具的模型，不保存修复权限。选择模型不会启动会话，也不改变普通会话或轻量分析的模型。使用 CLI 时，若模型目录为空，先确认所选 CLI 可用并已登录，再点击「刷新模型」。授权前会重新读取所选工具的模型目录，模型已下线或目录不可用时不能启用。不会自动改用全局默认模型。

使用自定义 API 时，点「管理模型提供商」配置渠道，返回后选择该渠道下的编码模型。HCode 用 `渠道 ID/模型 ID` 绑定本次选择，模型名可以包含斜线。API 密钥由 HCode 管理，调用方无需持有。轻量分析和编码可以使用不同的渠道和模型。

[自定义 API 会话](../src/main/agents/api/apiAgent.ts)在本机保存提示、回答和工具记录。发送前先保存会话，因此请求失败或中断也可能留下历史。任务文本、续接用的对话和工具读取的项目内容会发送至所选渠道。请选用可信且支持工具调用的模型。保存当前渠道（含更换密钥）会撤销使用该渠道的授权，其他渠道不受影响。

启用后，**同一系统账号下的本机程序都能直接发起只读排查**（仅修复的来源除外）。无需配对、复制令牌或配置项目白名单。调用会消耗模型额度，读取的项目内容可能发送至所选模型。请求回执和可续接会话的索引只存在于主进程内存。撤销、重新授权或退出应用后，旧版本失效，运行中的回合会收到中断请求。重启后会[重新校验并恢复只读排查](gworkloop-inference.md#启用状态与重启)。修复权限仅本次有效，支持只读的来源会恢复为只读，仅支持修复的来源保持关闭。旧回执和续接资格不会恢复。

**修复需要两步确认。** 先单独启用修复。随后每个修复请求，包括续接，都须在 HCode [确认本次项目目录和任务](../src/main/workLoop/approval.ts)。等待审批时回执为 `running`，拒绝时为 `cancelled`，不会启动该回合。确认后仍保留原生工具审批。

## 从 HCode CLI 调用

在「偏好设置 → HCode CLI → 调用指南」可复制命令和单行 JSON 示例。复制不会执行命令或调用模型。排查示例中的版本和项目路径需先替换，回查时沿用同一请求号。

按[本机连接说明](./gworkloop-inference.md#从-hcode-cli-调用)准备 Node 24+ 与命令路径。先查询状态，取得当前的 `revision`、`allowFix` 和可选的 `allowDiagnose`。

```zsh
hcode investigation status --json
```

每个任务生成一个 UUID 并与版本和目录一起保留，用于回查。以下为调用示例。请替换示例中的版本、目录和请求号。**实际调用 `send` 会启动所选工具的回合并消耗对应额度。**

```zsh
hcode investigation send --json <<'JSON'
{"revision":"当前版本","projectPath":"/example/project","requestId":"28fc8960-20e1-4a9c-97cd-334ae0bcd730","policy":"diagnose_first","text":"排查登录失败的原因"}
JSON
hcode investigation get --json <<'JSON'
{"revision":"当前版本","projectPath":"/example/project","requestId":"28fc8960-20e1-4a9c-97cd-334ae0bcd730"}
JSON
```

`send` 和 `get` 仅从标准输入读取一条 JSON。续接时给 `send` 增加 `resumeSessionId`，新回合使用新的 UUID，保持原策略。无需传入 `version`、`op` 和 `token`，这些字段、模型、工具或额外权限字段出现在输入中都会被拒绝。

每次命令只调用一次对应的 socket 操作。CLI 不自动切换授权版本，不重试、不轮询。标准输出仅含一行 JSON，`ok: true` 退出码为 0，`ok: false` 退出码为 1。收到 `running` 后，用原始版本、路径和请求号执行 `get`。若 CLI 报告 `invalid_response`（响应无效或不匹配）或 `timeout`（超过 60 秒），请求仍可能已被受理，请回查，避免重复派发。

## 同账号桌面项目与会话定位

`hcode projects list --json` 只读取桌面手动添加的项目，按根目录去重，排除应用管理的对话目录。返回 `{ok:true,version:1,projects:[{name,directory}]}`。不遍历文件，也不读取会话列表或聊天正文。**HCode 运行时同一系统用户的本机程序可查询这些名称和绝对路径，无需启用任一模型。** 超过 64 KiB 的单帧限制时整次返回错误，不截断目录。

`hcode investigation open --json` 从标准输入接收和 `get` 相同的三个字段，另加回执中的 `sessionId`。只接受当前授权、同一项目和同一任务回执登记的会话。目标工具从当前授权取得。主进程将窗口定位请求交给已有的外部会话入口，成功回复 `{ok:true,version:1,opened:true}` 仅表示已转交。项目移除、目录被替换、授权撤销或桌面重启后旧回执失效。该命令不创建、续接或发送消息。两条命令仅走同账号桌面入口，旧令牌套接字不新增权限。

## 宿主内部 Socket 协议

桌面设置只接收启用状态。以下为主进程的内部传输格式，CLI 调用方无需提供令牌或地址。

每个连接一次请求、一次响应，均为单行 UTF-8 JSON 加 LF，含 LF 最多 65536 字节。请求发出后保持双向连接，不要半关闭写端，读到 LF 和连接关闭为止。目录权限 0700，socket 权限 0600。字段严格匹配，多余字段会被拒绝。

```ts
type Base = { version: 1; token: string }
type Scope = Base & { revision: string; projectPath: string; requestId: string } // requestId 为 UUID

type Status = Base & { op: "status" }
type Send = Scope & {
  op: "send"; policy: "diagnose_first" | "fix_ready"; text: string; resumeSessionId?: string
}
type Get = Scope & { op: "get" } // requestId 为原 send 的 UUID

type StatusReply = { ok: true; version: 1; revision: string; projectPath: null; allowFix: boolean; allowDiagnose?: false }
type TurnReply = {
  ok: true; version: 1; requestId: string; revision: string; projectPath: string
  state: "running" | "succeeded" | "failed" | "cancelled" | "unknown"
  sessionId: string | null; summary: string | null
}
type Failure = { ok: false; version: 1; code: string }
```

`status` 的 `projectPath: null` 表示按请求选项目，响应不提供项目清单。旧版只接受固定路径的客户端需要同步更新。每次 `send` 和 `get` 必须携带已存在目录的规范绝对路径，不含 `..` 等冗余路径段。HCode 管理的非项目对话目录、其子目录以及指向它们的符号链接不可用。回执带原始请求路径，续接和回查需要使用相同路径。仅允许续接本次授权内已成功且策略相同的会话。即使两个项目使用了相同的请求号，也只能回查各自的任务。

在 HCode 移除项目时，只有该项目正在执行的任务会收到中断请求，其他项目和令牌不受影响。移除后仍可针对有效目录发起新任务。移除项目或发现路径指向了其他目录时，旧回执和续接记录失效。本次授权内保留原项目的请求号用于防止重复发送。原生会话历史仍由对应工具管理。

`send` 受理后立即返回 `running`，不等待模型。断开连接不会取消回合，用 `get` 查询进展，`get` 不会重新派发。协议没有取消操作，用户在 HCode 会话中停止或撤销授权。

`sessionId` 是对应 CLI 的原生会话标识或 HCode 自定义 API 会话标识。Claude 新建会话时预先指定 UUID，收到标识不能证明已执行。已知工具时可通过 `hcode://open-session?agent=<agent>&session=<id>` 打开，`agent` 与原工具一致。`summary` 只在 `succeeded` 时提供，取最终答复的前 2000 个 UTF-16 单元，答复为空时是 null。

| 状态 | 含义 |
| --- | --- |
| `running` | 正在启动、执行或等待用户在 HCode 审批 |
| `succeeded` | 收到所选工具正常结束的原生终态。只表示回合完成，不代表问题已修复 |
| `failed` | 任务发送前失败，或对应工具明确报告失败 |
| `cancelled` | 发送前已取消，或对应工具确认中断 |
| `unknown` | 任务可能已开始，但没有可信终态，例如 app-server 退出或请求超时。请在 HCode 核对，不要自动重发 |

| 错误码 | 触发条件 |
| --- | --- |
| `invalid_request` | 不支持只读的工具收到只读请求、目录不可用，或帧、版本、字段、文本不合规，包括空文本、NUL、`/review`、`/compact` 和 Codex 异步答复信封 |
| `unauthorized` | 令牌或 revision 不符，或未允许修复时请求 `fix_ready`。授权撤销时尚未完成的连接也返回此码 |
| `duplicate` | 该项目的 `requestId` 已受理过，用 `get` 查询。UUID 不区分大小写 |
| `busy` | 本授权已有回合在运行，或要续接的会话正被用户或协作占用 |
| `not_found` | `get` 在当前项目下未找到对应回执 |
| `conflict` | `send` 请求续接的会话不在当前项目和本次授权的可续接记录中，或策略与原会话不同。本次请求未受理 |
| `unavailable` | 主窗口已关闭、连接超过 60 秒，或宿主内部错误 |

当 `send` 返回 `busy`、`invalid_request`、`conflict` 时，GWorkLoop 允许重新预览并手动确认。`duplicate` 指向先前已受理的请求，应按原项目路径和请求号用 `get` 回查。连接中断、撤权、未查到回执或旧 socket 消失时均保留未决状态，不能据此判定任务未执行或自动重发。

## 权限

**同一系统账号的本机程序可以在任意符合上述条件的目录发起排查。** 项目绑定由 GWorkLoop 在客户端检查，HCode 不读取绑定配置。写入需要单独开启修复并逐次审批。没有累计调用次数限制，最多同时执行一个排查回合。

| 编码来源 | 只读排查 `diagnose_first` | 明确允许修复后使用 `fix_ready` |
| --- | --- | --- |
| Codex CLI | 使用只读沙箱并禁用网络，提权请求由 HCode 拒绝 | 使用工作区可写沙箱和 `untrusted` 审批 |
| Claude Code CLI | 研究模式，仅有 HCode 项目文件列表和读取工具，无原生编辑工具 | 使用 SDK 原生 `default` 模式与审批 |
| agy / Gemini CLI | 使用通过隔离验证的研究角色，只提供项目列表和读取能力 | 使用 ACP 普通会话的 `default` 模式与审批 |
| 自定义 API | `read-only`，仅列目录和读取项目文件 | `workspace-write`，增加写入和删除，逐次在 HCode 审批，不提供命令执行 |

[执行入口](../src/main/investigations/sessionRunner.ts)从 HCode 已启用的配置取得工具和模型，通过 AgentRegistry 选择对应实现。调用方不能指定其他工具、模型或权限。只读与修复不可跨策略续接。续接时 Codex 恢复原线程模型，Claude、agy 和自定义 API 仍指定原选择。首次需要原生审批时由 HCode 打开对应会话，用户在对应工具的权限规则下处理。修复模式下不同 CLI 的文件和命令权限可能不同，外部 MCP 服务也有自己的权限。

agy 严格只读与 HCode 既有的[受限角色版本判断](../src/shared/agyModels.ts)共用一份规则，目前限 macOS 上的 1.3.3 和 1.4.3。其他版本不允许单独启用只读排查。如果本来就需修复并显式同意，`status` 会返回 `allowDiagnose: false` 和 `allowFix: true`。缺省 `allowDiagnose` 的宿主支持只读。GWorkLoop 在发送前核对能力，不会把只读自动升级为修复。只读任务在 agy 版本变化后再次校验，不能继续时不向模型发送正文。

这些回合不注册 HCode 委派和记忆工具。撤销、修改对应工具路径、保存对应 API 渠道或退出 HCode 都会中断关联任务并使令牌失效。HCode 仅对匹配请求、原生会话和工具的可信终态交付摘要。Codex 另需原生回合号。未经核对的回执不会被用来续接。

## 隔离测试

```zsh
pnpm exec vitest run src/main/investigations src/main/workLoop
```

[host.test.ts](../src/main/investigations/host.test.ts) 使用临时目录、真实 Unix socket、执行锁和 Codex 会话实现，模拟 app-server 传输和其他工具的 Provider。Claude 和 agy 另有 [SDK 替身](../src/main/agents/claude/__tests__/nativeSession.test.ts)和 [agy 协议替身](../src/main/agents/agy/__tests__/nativeSession.test.ts)验证原生身份登记。[API 集成测试](../src/main/investigations/api.test.ts)使用真实的本机会话与模拟模型响应，覆盖项目工具权限、同模型续接、审批和渠道撤销。[cli.test.ts](../src/main/investigations/cli.test.ts) 用独立 Node 子进程调用仓库内的 HCode CLI，验证请求、回执和凭据隔离。隔离测试不启动真实编程工具或模型。真实登录、原生审批和跨进程续接仍待真机验证。
