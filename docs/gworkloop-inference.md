# HCode CLI 一次性分类推理（v1）

## 选择轻量分析模型

在桌面端打开「偏好设置 → HCode CLI → 能力配置 → 轻量分析」，选择分析来源、模型和推理强度，再点「启用轻量分析」。不用填写次数，也不用选择项目。HCode 按任务、来源和模型记住手选强度，与[编码重任务](./gworkloop-investigation.md)和普通聊天互不影响。

首次选择模型时，若模型支持 `low`，轻量分析会预选该档。也可以选择「CLI 默认」或「服务默认」，此时 HCode 不传强度参数，后续仍记住这个选择。Codex 轻量分析忽略用户配置，不会读取普通聊天的强度偏好。可选档位来自 CLI 模型目录或自定义 API 的模型配置。没有可确认的档位时，选择器置灰并使用默认值。已保存的档位失效时，请重新选择后启用。

启用后卡片显示本次绑定的强度，调用方不能覆盖它。需要更改时，只撤销并重新启用轻量分析，CLI 会重新读取状态。

| 分析来源 | 准备工作 | 运行方式 |
| --- | --- | --- |
| [Codex CLI](https://developers.openai.com/codex/cli/reference/) | 在本机安装并登录，按需到「模型与 CLI」配置路径 | 单次执行，临时会话、只读沙箱，忽略用户配置及自定义规则 |
| [Claude Code CLI](https://code.claude.com/docs/en/cli-reference) | 在本机安装并登录，按需到「模型与 CLI」配置路径 | 单轮文本输出，关闭工具、钩子和会话持久化 |
| 自定义 API | 点「管理模型提供商」添加渠道与模型 | 使用 HCode 保存的渠道和密钥，按协议请求最多 256 个输出 Token |

CLI 路径无需另填 API Key。HCode 在启用前检查可执行文件和模型目录，不发送真实证据试探权限。每次分类使用独立临时工作目录，通过标准输入传入证据，不把证据写入命令参数，不向子进程转发宿主令牌或 API 密钥环境变量。CLI 自定义网关配置可能不生效。登录失效、当前账号无权使用所选模型、版本不支持所需参数或返回格式不符时，本次调用失败，不会自动换渠道或重发。CLI 的实际输出用量由对应工具决定，不能保证与 API 的输出上限一致。

### 临时会话与历史

轻量分析不创建 HCode 聊天。Codex 使用 `--ephemeral`，Claude 使用 `--no-session-persistence`。自定义 API 使用单次分类请求，不创建编码会话。

**轻量分析不支持 agy。** 本机使用 agy 1.6.6 和 `--no-server` 做了一次验证。初始化时已返回原生会话 ID，并生成对应的非空会话数据库文件。进程退出后复查，文件仍在。初始化还报告了 60 个工具，超出轻量分析的隔离范围，HCode 在发送合成消息前即中止调用。未发现该会话的文本记录或摘要索引，无法推断桌面端是否显示。

为避免定时分析堆积会话文件，分析来源将 agy 置灰并在下方说明原因。旧偏好会提示重新选择，[主进程](../src/main/inference/host.ts)也拒绝启用。需要使用 agy 时，仍可在[编码重任务](./gworkloop-investigation.md)中选择。

### Codex 轻量分类的输入开销

本次进程使用固定的分类角色，收紧技能目录并关闭插件，不改变聊天或编码会话的默认配置。使用 [Codex 配置参数](https://developers.openai.com/codex/config-reference/) 中的 `model_instructions_file`、`skills.include_instructions`、`skills.max_context_tokens` 等选项。角色文件只含固定文案，权限 0600，与空工作目录分开，进程结束时一起回收。证据仍只通过标准输入传递，保留临时会话、只读沙箱和返回事件检查。配置支持和实际节省量取决于 CLI 版本和渠道。

2026-12-30 在开发版分类模块进行四次合成对照。每次调用均使用 Codex `gpt-6.2-sol`、medium 和相同的 353 字符分类输入。各组仅一次，均正确返回软件问题、需要回复和建议排查，输出 26 Token。

| 逐步增加的配置 | 总输入 | 其中缓存命中 | 耗时（毫秒） |
| --- | ---: | ---: | ---: |
| 原轻量配置 | 25,453 | 3,072 | 8,537 |
| 精简技能说明及目录 | 22,300 | 3,072 | 8,587 |
| 再关闭插件 | 22,240 | 0 | 8,038 |
| 再使用专用分类指令 | 16,784 | 3,072 | 9,586 |

末组较首组少 8,669 个输入 Token。剩余输入的组成不能从回执分解。本次未测业务语料、平均延迟或实际费用。

#### 隔离多 Agent 工具目录

Codex CLI 0.179.0 在已有的 `features.multi_agent=false` 和 `features.multi_agent_v2=false` 下仍会把自定义 Agent 的说明放进请求的开发者工具定义。[轻量分类入口](../src/main/inference/cli.ts)仅对这次进程追加 [`agents.enabled=false`](https://developers.openai.com/codex/config-reference/)，保留已有开关。普通聊天和编码排查仍使用各自的配置。

2026-12-30 的离线复测使用临时 HOME 和 CODEX_HOME，模型提供商指向本机回环地址的 Responses 测试替身。固定同一份 343 字符合成分类输入，分别在临时目录放入带独特标记的 Agent 和技能，核对请求中是否含标记。下表是解压并重新序列化后的 JSON 字节数，不含请求头，不代表 Token 数或费用。

| 临时目录内容 | 变更前（字节） | 变更后（字节） |
| --- | ---: | ---: |
| 空目录 | 27,700 | 19,774 |
| 136 个模拟 Agent | 55,381 | 19,774 |
| 136 个模拟 Agent 和 50 个模拟技能 | 55,381 | 19,774 |

升级 CLI 后应复查各组请求大小是否仍与目录无关，且请求里不含模拟 Agent 或技能的标记。具体字节数会随版本和说明长度变化。仅关闭多 Agent 工具后，开发者工具定义消息仍占 12,059 字节，包含 `functions` 和 `clock`。

使用相同的 343 字符合成输入，通过开发版 HCode 轻量分类模块实测一次 Codex `gpt-6.2-sol`、medium。回执总输入 6,531 Token，其中缓存命中 2,304，未命中 4,227，输出 26，耗时 8,858 毫秒。结果为故障、需要回复、建议排查，证据引用正确。调用结束后未留下新增分类临时目录。

本次总输入比上轮专用分类指令的 16,784 少 10,253 Token（约 61.1%）。两轮的合成输入分别为 353 和 343 字符，缓存命中量也不同。该差值仅供单次样本比较，不能据此推算平均节省比例或费用。

#### 省略工作环境和交互工具

轻量分类不挂载项目目录。Codex 在临时空目录执行，默认仍会把临时路径作为环境信息发给模型。HCode 通过进程级[配置项](https://developers.openai.com/codex/config-schema.json)省略该信息，保留固定分类角色、权限说明、只读沙箱和临时会话。项目目录仅在[编码任务](./gworkloop-investigation.md)中使用。

沿用上面的本机测试替身和 343 字符输入，按顺序叠加配置。下表只度量离线请求体。

| 本步配置 | JSON 字节数 |
| --- | ---: |
| 仅完成前一阶段优化 | 19,774 |
| 省略环境信息 `include_environment_context=false` | 19,077 |
| 关闭提问 `tools.experimental_request_user_input.enabled=false` 和等待 `features.sleep_tool=false` | 17,008 |
| 排除[嵌套工具](https://developers.openai.com/codex/config-reference/) `features.code_mode.excluded_tool_namespaces=["functions","clock"]` | 14,741 |

三个临时目录样本的最终请求均为 14,741 字节。另测一次带结构化背景的合成回复，得到 14,971 字节。各组均保留了本批证据和传入的背景，未发现临时路径或模拟目录标记。环境信息省略后，不应依赖 CLI 自动提供的日期和时区来推断相对时间。

在本次 CLI 和模型组合中仍可见 `exec`、`wait` 和 `send_message_to_user_async` 三个顶层定义。排除嵌套工具不能保证顶层工具不可调用。分类指令禁止使用工具，HCode 拒绝包含工具事件的回执，且不会切换其他渠道重试。

开发版 HCode 轻量分类模块使用相同的 343 字符合成输入、Codex CLI 0.179.0、`gpt-6.2-sol` 和 medium 档位对照。前一行复用上轮回执，本轮只调用一次。两次均正确识别故障、需要回复、建议排查，引用正确，调用后均未留下新增分类临时目录。

| 配置阶段 | 总输入 Token | 其中缓存命中 | 未命中缓存 | 输出 Token | 耗时（毫秒） |
| --- | ---: | ---: | ---: | ---: | ---: |
| 已关闭多 Agent 工具 | 6,531 | 2,304 | 4,227 | 26 | 8,858 |
| 再省略工作环境、提问、等待和嵌套工具说明 | 5,532 | 0 | 5,532 | 26 | 13,191 |

总输入减少 999 Token（15.3%），未命中缓存的输入增加 1,305 Token，耗时增加 4,333 毫秒。各组只有一个样本，无法判断缓存变化的原因、平均耗时或实际费用。

## 本机连接

首次使用或从未保存启用状态的旧版升级时，两项能力默认关闭。启用轻量分析后，**同一系统账号下的任何本机程序都能提交分类证据并消耗模型额度**。无需配对、令牌或项目授权。程序不能通过此接口读取密钥、修改模型、传系统提示词、指定工作目录或访问会话历史。

[桌面入口](../src/main/workLoop/local.ts)在当前用户的私有目录（0700）发布 `~/.hcode-gworkloop/endpoint.json`（0600），只记录地址和协议版本。命令每次检查所有权和权限，通过私有 Unix socket（0600）连接，不监听 TCP。开发环境使用独立目录，调用未打包的桌面端时设置 `HCODE_CLI_DEV=1`。

撤销、重新启用、修改对应 CLI 路径、保存使用中的 API 渠道或退出 HCode 都会使旧版本失效并中止在途推理。重启后重新校验已启用的模型，创建新的授权版本。HCode 不创建分类聊天记录，不把原始输入输出写入日志。CLI 和服务商的数据处理取决于各自的配置与政策。

### 启用状态与重启

用户在桌面「偏好设置 → HCode CLI」启用轻量分析或只读排查后，[启动逻辑](../src/main/workLoop/startup.ts)分别在本机用户数据目录写入 `cli-analysis.json` 和 `cli-coding.json`。文件权限为 0600，仅保存来源、模型选择和可选推理强度。修复授权、密钥、调用凭据、项目、消息与历史回执均不写入这两份配置。普通模型偏好不会启用本机能力。

重启后先检查原渠道、模型、档位和对应权限，状态查询等待该能力校验完成。校验失败的能力保持关闭并清除失效配置，请核对来源后重新启用。恢复过程不提交分类或排查任务。撤销授权、切换对应 CLI 路径或保存对应 API 渠道会取消该能力的自动恢复。

每次启动仍使用新版本和临时凭据。旧预览失效，依赖授权版本的客户端应重新核对。修复仅本次运行有效，详见[编码任务权限](gworkloop-investigation.md)。

## 从 HCode CLI 调用

在「偏好设置 → HCode CLI → 调用指南」可复制命令和单行 JSON 示例。复制不会执行命令或调用模型。新请求请使用新的 UUID。

使用 Node 24+。macOS 应用自带命令，GWorkLoop 自动查找默认安装位置。若要在当前终端直接输入 `hcode`，可执行以下命令。状态检查不调用模型。

```zsh
export PATH="/Applications/HCode.app/Contents/Resources/bin:$PATH"
hcode status --json
hcode inference status --json
```

总览返回 `desktopVersion`、`analysis` 和 `coding`，未启用的能力为 null。分别查询各通道状态可取当前授权版本。运行 `hcode inference run --json` 时从标准输入传入下文的 `request`。需要预览确认的客户端应传 `{revision, request}`，CLI 先核对预览版本，发现变化就拒绝发送。实际执行会消耗模型额度。仓库已安装依赖时，命令名也可换成 `node scripts/hcode.mjs`。

以下示例会实际向所选模型发送一次请求。

```zsh
hcode inference run --json <<'JSON'
{"version":1,"requestId":"9e89e644-376d-4b90-a4a0-440d7b91dc99","purpose":"classify","schema":"triage-probe.v1","evidence":[{"id":"m1","text":"点击保存时崩溃"},{"id":"m2","text":"重新打开后仍能复现"}],"maxOutputTokens":256}
JSON
```

`run` 只从 stdin 读取一条请求，读到 EOF 后先查 status 取得版本，再用新连接提交。每个新请求生成独立 UUID。stdout 仅一行 JSON，成功退出码 0，失败退出码 1。CLI 不自动重试。断开连接会取消推理。每个通道一次处理一笔请求，CLI 全程和宿主每个连接分别限时 60 秒。

## 增量分类的可选前文

调用方可执行 `HCODE_INFERENCE_CONTEXT=1 hcode inference status --json` 查询支持情况。只有返回 `contextVersion: 1` 才可在本批 `request` 中附带 `context`，执行 `hcode inference run --json` 时也要设置同一环境变量。默认查询保持旧版字段。旧 CLI 或旧宿主未声明支持时，调用方继续按原协议预览和发送本批证据。

`analyzedCount` 为同一事项已成功分析的消息数，必须是正安全整数。`issue` 和 `important` 分别表示本机规则是否命中问题、紧急信号。上次分类 `last` 只含类别、是否需回复和是否建议排查。对象各层拒绝额外字段，禁止携带旧原文、标识、提要和自由文本指令。前文不占用证据编号，模型只能引用本批消息。

新版 CLI 仅在宿主对无正文的扩展状态查询明确返回 `invalid_request` 时改查基础状态。已确认的请求若带有前文且能力不可用，调用失败，禁止剥离前文重发或重试推理。旧令牌接口不支持前文。

## 自动分类合批

调用方同时设置 `HCODE_INFERENCE_CONTEXT=1` 和 `HCODE_INFERENCE_BATCH=1`，通过 `hcode inference status --json` 查询能力。只有同时返回 `contextVersion: 1` 和 `batchVersion: 1` 才能合批。默认不增加状态字段。旧宿主明确拒绝无正文查询时，CLI 先查仅含前文的状态，再按需查基础状态。已提交的推理不降级、不重发。

`hcode inference run --json` 需要保留上述两个环境变量，通过标准输入传一行 `{revision, request}`。以下是合批的 `request` 示例，实际使用时生成新的请求 UUID，并在外层绑定已确认的授权版本。

```json
{"version":1,"requestId":"66d7faad-bd8a-45d1-a432-1696c0545c63","purpose":"classify","schema":"triage-batch.v1","items":[{"id":"i1","evidence":[{"id":"m1","text":"点击保存时闪退"}]},{"id":"i2","evidence":[{"id":"m2","text":"明天十点例会"}]}],"maxOutputTokens":256}
```

- GWorkLoop 仅在用户重新预览并确认后，合并同一次扫描中同群同项目的 2–3 个自动分类事项。群、项目和事项原始标识不发给宿主，业务范围由调用方核对。手动分析和单个事项仍使用 `triage-probe.v1`。
- 事项必须依次使用 `i1`、`i2`、`i3`，各自可有上述 `context`。整批共用 20 条证据、12,000 个码点和 256 输出 Token 的协议上限，CLI 的实际输出由提供方决定。证据编号在整批唯一。
- 成功帧沿用下文的信封，`result` 为与输入等长、顺序一致的数组，每项在单事项结果上增加 `id`。宿主和命令行分别校验顺序与逐项引用，缺项、乱序或跨项引用均拒绝整批。用量与耗时属于整个请求，不能重复累计。
- 同一请求内的文本对模型相互可见。引用校验可拦截越界编号，无法保证模型在语义上不受同批内容影响。旧令牌接口不接受合批。

## 宿主内部 Socket 协议

桌面设置只接收启用状态。以下为主进程的单事项内部传输格式，CLI 调用方无需提供令牌或地址。

每连接一个请求、一个响应，均为单行 UTF-8 JSON 加 LF，含 LF 最多 65536 字节。发送后保持双向连接，不能半关闭写端。收到完整响应后由宿主关闭。字段严格匹配，以下对象用 TypeScript 表示。

```ts
type Query = { version: 1; op: "status" | "models"; token: string; contextVersion?: 1; batchVersion?: 1 }
type Status = {
  ok: true; version: 1; profile: "gworkloop"; revision: string
  model: string; purpose: "classify"; remaining: number | null; contextVersion?: 1; batchVersion?: 1
}
type Run = {
  version: 1; op: "run"; token: string; profile: "gworkloop"; revision: string; usageDetails?: true
  request: {
    version: 1; requestId: string; purpose: "classify"; schema: "triage-probe.v1"
    evidence: { id: string; text: string }[]; maxOutputTokens: 256
    context?: {
      analyzedCount: number; issue: boolean; important: boolean
      last: { category: "bug" | "notice" | "other"; needsReply: boolean; candidate: boolean }
    }
  }
}
type Success = {
  ok: true; version: 1; requestId: string; revision: string; model: string
  result: {
    category: "bug" | "notice" | "other"; needsReply: boolean
    candidate: boolean; evidenceIds: string[]
  }
  usage: { input: number; output: number; cachedInput?: number; cacheWrite?: number } | null; elapsedMs: number
}
type Failure = {
  ok: false; version: 1
  code: "unauthorized" | "invalid_request" | "budget" | "duplicate" | "unavailable"
      | "invalid_response" | "timeout" | "cancelled" | "busy"
}
```

两种查询都只返回当前授权的 Status。新版 remaining 固定为 null，表示宿主不限制累计次数。兼容旧宿主时，数字 0 仍表示次数已用尽，budget 仅用于旧宿主。CLI 模型标识包含来源前缀，如 claude/haiku。API 沿用原模型标识。用量未知时 usage 为 null，调用方不能将其记成零。

本机命令默认保持 v1 的 `usage` 格式。调用方为单次 `hcode inference run --json` 设置环境变量 `HCODE_INFERENCE_USAGE=cache` 时，可额外获得 `usage.cachedInput`（缓存命中）与 `usage.cacheWrite`（缓存写入）。旧命令忽略变量，旧令牌模式仍只返回总数。两个分项都计入 `input`，总量仍为 `input + output`。缺失表示未报告，不能作零处理。Codex 已将命中计入输入，Claude CLI 的输入另加读写分项后统一口径。自定义 API 当前只报告总数。

Run 原样带回 revision，过期版本或令牌返回 unauthorized，旧 socket 已关闭时客户端返回 unavailable。单事项请求的证据为同一事项本批选中的消息，共 1–20 条，ID 在 m1 至 m20 中唯一，正文非空且每条最多 2000 个 Unicode 码点，总计最多 12000 个。调用方负责按事项分组。固定模板要求忽略跨题信息，问题仍存在且触发线索足够才标为候选。宿主复核完整流、结果字段和引用，引用必须是本次输入 ID 的非空有序子序列。语义判断仍依赖模型。

格式错误、鉴权失败、重复和通道繁忙不会触发新推理。模型流异常不交付部分结果。调用方应核对请求 ID、版本、模型和证据引用，遇到不匹配时丢弃结果。

## 隔离测试宿主

从仓库根运行 `pnpm exec vitest run src/main/inference src/main/workLoop`。[渠道与协议测试](../src/main/inference/host.test.ts)覆盖真实 Unix 回环和仓库命令行，[本机 CLI 测试](../src/main/inference/cli.test.ts)用临时可执行替身验证参数、输入、回执、用量和撤销。无需启动 Electron 或访问本机渠道。

[host.ts](../src/main/inference/host.ts) 导出 `InferenceHost`。以下示例使用同一测试文件中的 `store`、`stream`、`cli` 和 `probe` 替身与辅助函数。第二参数可指定有写权限的短绝对路径，完整 socket 路径最多 103 字节。不要打印授权返回值。

```ts
it("使用本地模拟渠道", async () => {
  vi.stubGlobal("fetch", async () => stream());
  const isolated = new InferenceHost(store, process.cwd());
  try {
    const grant = await isolated.enable({ source: "api", selection: "local/org/test" });
    expect(await cli(grant, "run", probe())).toMatchObject({ ok: true });
  } finally {
    isolated.revoke();
  }
});
```

`host.status()` 返回不含令牌的状态或 null。`host.revoke(channelId)` 可按渠道撤销。生产入口仅由桌面主窗口管理授权，预加载没有 run 通道。
