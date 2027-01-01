# HCode

macOS 桌面版 AI 编程助手工作台，界面与对话卡片基于 [ZCode](https://github.com/zai-org/ZCode)。在同一套界面中统一管理 **Claude Code**、**Codex**、**Antigravity**、**DeepSeek Harness** 和**自定义 API**，按项目混排会话。

## 核心特性

### 会话与项目
- **多 CLI 统一工作台**：同一界面管理 Claude Code、Codex、Antigravity，按项目混排历史与实时会话（自动同步终端新建或更新的会话），支持多标签页与会话置顶。
- **项目与非项目工作区**：手动添加、置顶或移除项目文件夹；也可在独立“对话”分区直接发起非项目会话（使用 HCode 托管的默认工作目录，不污染项目列表）。
- **高效对话交互**：流式输出、随时停止（`Esc`）、回合中插话（`Enter` 插话 / `Tab` 排队）、输入建议、文件与图片附件（粘贴/拖入/选择）以及工具审批卡片。
- **模型、权限与用量统计**：按 CLI 切换模型与权限模式；侧边栏展示各 CLI 的 5 小时 / 每周订阅剩余额度与重置时间；记录每轮 TTFT、输出吞吐与会话累计用量。
  - 在「设置 → 模型与 CLI → Claude Code → 额度自动刷新 · 出口 IP」填写 IPv4 或 IPv6 并保存，留空表示不限制。「填入当前 IP」读取 IPLeak 看到的公网地址，保存后生效。请先切换到允许的线路，确保 IPLeak 与 Claude 使用相同分流。
  - 启用后，Claude 额度自动查询前会通过 [IPLeak](https://ipleak.net/json/) 检测出口，只在本机比对 IP。地址不匹配或检测失败时跳过本轮，保留上次额度。点击额度面板的刷新按钮可直接查询。聊天、模型选择和其他 CLI 不受影响。

### DeepSeek Harness 和第三方模型

- **安装桥接插件**。在 HCode 桌面端的「设置 → 模型与 CLI → DeepSeek Harness」点击「复制插件地址」，粘贴到 Harness 的「插件 → 添加插件」并安装。完全退出并重启 Harness，回到 HCode 点击「重新检测」。安装前请阅读[桥接插件的本机访问范围](plugins/hcode-harness/README.md)。
- **继续原会话**。打开 HCode 的「设置 → 模型与 CLI」，确认已连接的进程 PID。在同一项目下打开原会话即可查看历史、工具结果和任务输出。默认仅允许向工作区或只读会话发送消息。核对宿主权限后，可在输入框选择「允许高权限会话」，也可在 DeepSeek Harness 设置卡片中设为默认。实际权限和审批由 Harness 管理。
- **单独配置渠道**。在桌面端打开「设置 → 模型提供商 → 添加模型提供商」，在「接入方式」选择模板自动填入提供商 ID、协议和基础 URL，或手动配置。请先核对服务区域、域名，再填写密钥。切换模板会清空本次输入的密钥和模型。支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages、Gemini API。建议使用 HTTPS。在可信内网中也可填写 HTTP 地址（含版本路径，如 `http://gateway.lan:18082/v1`）。除本机回环地址外，在获取模型或直接保存前需核对地址并确认明文传输风险。取消不会发送密钥或保存配置。同一地址确认后可继续保存，更换地址需重新确认。点击「从模板选择」可离线搜索，点击「获取可用模型」会带密钥查询提供商。勾选后点「更新列表」，也可手填模型 ID。按模型展开「选项」设置上下文窗口、最大输出和思考强度，再保存提供商。
- **选择模型**。在新对话输入框右下角点击模型名，选择「自定义 API」，只有一家提供商时直接选模型，多家时先选提供商，再选模型。多家提供商或模型超过四个时，可直接搜索提供商、名称或原始模型 ID，也可从「最近使用」选择最近手动选过的三个可用模型。搜索覆盖当前会话可用的全部提供商，清空搜索会返回原列表。未选模型时不能发送。已有对话仅可切换同一提供商的模型。在「模型提供商」中可指定新建 API 对话的默认模型。
- **模板来源**。HCode 内置从 [pi-ai](https://github.com/earendil-works/pi/tree/main/packages/ai) 生成的[模型目录](src/renderer/app/settings/apiPresets.generated.json)，遵循 [MIT 许可](docs/pi-ai-LICENSE.txt)。使用时无需安装 Harness。目录只提供候选 ID，账户可用性和工具支持以提供商为准。依赖专用鉴权、部署信息或其他协议的服务不在模板内。维护者可运行 `node scripts/sync-api-presets.mjs` 从本机 Harness 随附的 pi-ai 重新生成，也可传入 pi-ai 包根目录。发布前复核端点差异并运行 `pnpm exec vitest run src/main/agents/__tests__/apiPresets.test.ts`。
- **查看进度**。自定义 API 和 Harness 在会话中显示等待响应、思考、准备调用工具、工具执行和回复状态。每次模型请求算一步，同一步可以调用多个工具。仅在收到思考信号时显示「思考中」，不展示或保存推理原文。输出 Token 按已上报的用量累计，有些渠道到每步结束才返回用量，未上报时不显示计数。Harness 的命令优先显示用途，展开可核对命令和输出。更新桥接插件后需完全退出并重新打开 DeepSeek Harness，才能加载新版。
- **API 长任务**。启用工具后，HCode 会把工具结果交回同一模型，单轮没有固定时长、步数或工具调用次数上限。等待模型首次响应或后续数据时，连续 5 分钟没有响应会停止本轮。收到响应后重新计时，执行工具和等待审批期间暂停计时。按量渠道可能持续计费，可随时手动停止。上下文占用按最近一步上报的输入量显示。
- **API 工具权限**。在「设置 → 模型与 CLI → 自定义 API」设置默认权限，也可在发送前按对话选择。默认「仅对话」不开放工具。「只读」可查找和读取项目文本。「工作区写入」另允许逐次审批后写入或删除单个文件，不执行命令。「完全放行」无需审批即可执行本机 zsh 命令，能访问项目外文件，请只用于可信渠道和项目。单条命令最长 120 秒，合并输出最多 64 KiB。修改权限前需先结束当前回合。
- **数据边界**。渠道密钥由 Electron safeStorage 加密保存在本机，无法从远程管理。选定渠道会收到输入文本、成功回合的对话历史及当前回合的工具结果，可能包含文件内容和命令输出。API 会话按项目在本地保存对话文本和工具摘要，回复中可能引用工具结果。更换渠道、协议或地址需新建渠道或会话。API 不接管 Harness 历史、插件或附件。
- **普通委派**。在「设置 → 模型与 CLI → AI 委派」开启后，三种 CLI、自定义 API（「仅对话」除外）和 Harness（桥接 0.1.5 起）均可在 HCode 普通对话里发起任务。指定目标和操作范围，例如「让自定义 API 读取项目 README 并总结」。模型需支持工具调用。可查看执行结果和续接成功的子会话。任务和结果会在所选渠道间传递，可能产生额外费用。
- **子会话权限**。API 子会话每次派发和续接时读取 API 默认权限。只有主会话与 API 默认权限都完全放行时才可执行命令。其他可执行来源最多开放工作区写入，由用户逐次审批。仅完全放行的主会话可指派 Harness，是否允许连接高权限会话取决于 Harness 默认设置，实际工具仍由原生沙箱和审批管理。Harness 作为来源不会传递免审批权限。只读来源仅可委派支持严格只读的目标。API 与 Harness 作为目标仅支持普通执行，不支持严格只读研究或强制文件隔离。子会话不会递归获得 HCode 委派工具。

### 开发辅助与界面
- **内置终端**：支持底部（`⌘J`）和右侧独立多标签终端，使用本机登录 shell，切换项目或收起面板时保留进程。
- **文件预览与改动历史**：点击消息或工具卡片中的文件路径在右侧分栏预览（支持 Markdown 渲染、HTML 沙箱交互与源码切换，本地 HTML 单页上限 100 MiB、单个依赖上限 50 MiB，源码高亮上限 256 KiB）；每个会话保留最近 20 轮文件改动清单与 diff。
- **任务、子代理与 Git**：展示任务清单、原生子代理记录及后台任务状态；新建会话时可直接创建并切换 Git 分支。
- **个性化体验**：支持编程模式 / 办公模式切换、自定义图片或静音视频背景、视图缩放及 macOS「减少动态效果」适配。

### 多 AI 协作与扩展
- **四种工作方式**：输入框可随时切换工作方式（保留草稿与附件）：

| 工作方式 | 说明 |
| --- | --- |
| 普通对话 | 与当前 AI 对话；开启「AI 委派」后可由当前 AI 按需调用其他 CLI（支持并行审核、验证与实现，也可指定严格只读或限制可写文件） |
| 协作执行 | 由当前 Claude / Codex 会话生成计划并委派其他 AI 执行与审查，支持隔离副本交付与用户确认后采纳 |
| 专家评审 | 按任务推荐多角色 / Skills 专家独立研究、交叉互审，并在原会话汇总共识、分歧与未验证项 |
| 多模型对比 | 同一输入并发发送给多个 AI，并排展示回复 |

- **普通委派跟随主会话权限**。普通审核、研究和执行都使用 `call_agent` 的 `execute`。审核时由主 AI 在提示词中明确禁止修改文件。主会话完全放行时，CLI 子会话也有写入能力，API 和 Harness 还受各自的权限限制。需要强制禁止写入时请明确要求「严格只读」。计划模式和只读主会话只能使用隔离委派，目标不支持时会停止并说明原因。
- **普通并行委派**。例如「让 Claude 和 Gemini 一起验证，禁止修改项目文件」。主 AI 先按分工逐项调用 `call_agent`，再用各自的 `invocationId` 等待结果。支持后台委派的会话可通过 `canExecuteParallel` 查询此能力。子 AI 共享项目目录，保留各自 CLI 的原生工具。主 AI 在提示词中指定每项职责和可改文件，同一文件只交给一个写入方。普通并行不按隔离模式的版本清单拦截，也不强制检查文件分工。
- **强制文件隔离**。明确要求限制可写文件时，主 AI 检查 `canExecuteScopedParallel`，使用 `call_agents` 提交最多两项文件清单互不重叠的任务。批次独占项目的委派写入权限，子任务只能通过宿主工具写入指定文件，构建和测试由主 AI 在批次结束后按授权执行。严格只读和强制文件隔离仍需目标 CLI 支持，无法隔离时不会自动放宽权限。
- **跨 CLI 审批**。Claude 和 Antigravity 的自动接受编辑委派给 Codex 时按逐条审批处理，避免自动放行命令。Codex 工作区模式委派给另外两家时使用自动接受编辑。电脑和手机均可在主会话中展开子 AI 的审批请求。任务结束后可切换权限，续接按当前权限重新检查。聊天历史和附件不会自动传给子 AI。
- **后台委派**：普通对话的单项和并行委派会返回任务编号。Claude、Harness 和新建的 Codex 主会话等待结果时可按 `Enter` 插话，子任务继续执行。插话只发给主会话，想单独中止子任务可在右侧点「停止调用」。主回合正常结束后仍可查询结果，按 `Esc` 主动停止会取消本回合派出的任务。使用旧版同步工具的 Codex 线程需新建会话才能后台并行。Antigravity 作为主会话时仍使用消息排队。
- **长期记忆库**：可在「设置 → 通知与系统 → 记忆」开启（默认关闭），在 Claude / Codex / Antigravity 会话中自动读写本机全局与项目级记忆。
- **MCP 与 Skills**：在设置页管理 Claude 与 Codex 的 MCP 服务器与技能（HTools 接入见 [HTools MCP 接入说明](docs/htools-mcp.md)）。
- **手机远程操控**：支持两种连接方式——**GTools 云中继**（免 SSH 扫码 / 6 位配对码一键绑定多台电脑，经 GTools App 访问）与**自建 VPS + SSH 反向隧道**（部署见 [远程操控部署指南](docs/HCode-远程操控-服务器部署与验收指南.md)）；移动端支持查看会话、处理审批、继续对话与分页按需加载。
- **云节点文件直传**。支持的 GTools 云会话优先直传附件、识图输入、会话图片、原图和文件预览。消息、审批和状态仍走网关。上传及下载文件支持暂停和当前页面内的断点续传。直连不可用时，20 MiB 以内自动回退云中继，更大文件需要逐个确认。中继会占用 GTool VPS 带宽。自建 VPS + SSH 沿用原流程。详见[直传范围与验收](docs/development.md#云节点文件直传)。

## 使用

### 环境要求
- macOS（Apple Silicon）
- Node 24+、pnpm 10+
- Go 1.25+（仅 macOS 构建云直传组件时需要，运行已打包应用无需安装）
- 已登录 `claude`、`codex`、`agy` 中至少一个 CLI（默认从登录 shell 的 `PATH` 查找，可在设置中指定路径）

### 常用命令

```bash
pnpm install
pnpm dev          # 开发模式（Vite HMR + 主进程自动重启）
pnpm typecheck    # 类型检查
pnpm test         # 单元测试（vitest）
pnpm dist         # 打包未签名 DMG 到 release/
pnpm install:app --verify-only  # 只验证构建与签名，保留正在运行的应用
```

### 从 HCode 内更新本机应用

保存工作并确认要安装的工作区后，可让代理执行以下命令，也可在 HCode 内置终端运行。首次安装或更换证书时，先按[本机开发签名](docs/development.md#本机开发签名)配置签名身份。

```bash
pnpm install:app --external
```

命令会打开独立的 macOS 系统终端，**用当前工作区的源码构建，包含未提交改动**，不会自动拉取或合并分支。请保持系统终端打开。签名校验和备份完成后，安装器会正常退出 HCode，替换 `/Applications/HCode.app`，再打开新版并检查主进程。正在运行的会话任务可能中断。

- **防止重复安装**。只执行一次上述命令，不要交给 `launchctl submit` 或常驻服务重跑。每个外部任务只能启动一次。构建和已安装文件都与上次记录一致时，跳过退出、备份、替换和重启。
- **只试跑**。使用 `pnpm install:app --external --verify-only` 验证终端交接、打包和签名，应用会保持运行。
- **查看结果**。发起命令会打印任务目录。系统终端显示最终结果，目录下的 `exit-code` 为 `0` 表示成功，非零时查看 `install.log`。缺少退出码时还不能确认结果。
- **备份与恢复**。旧版 ZIP 保存在 `~/Library/Application Support/HCode-install-backups`，成功后保留最近两份。详见[安装流程与故障恢复](docs/development.md#安装流程与故障恢复)。
- **已在系统终端中**。直接运行 `pnpm install:app`，安装后手动打开应用。加 `--relaunch` 可自动重新打开。

### 其他提示

- **首次打开未签名应用**：如被系统拦截，右键 `HCode.app` →「打开」，或执行 `xattr -dr com.apple.quarantine /Applications/HCode.app`。
- **开发调试**：`HCODE_CDP_PORT=9229 pnpm dev` 开启远程调试端口；`HCODE_DEBUG=1` 打印 Claude 子进程 stderr。

### 常用快捷键

| 快捷键 | 功能 | 快捷键 | 功能 |
| --- | --- | --- | --- |
| `⌘K` | 快速切换项目 / 会话 | `⌘N` | 新建会话 |
| `⌘F` | 搜索会话全文 | `⌘B` | 切换侧边栏 |
| `⌘1–9` | 切换已打开的会话 | `⌘J` | 打开 / 收起内置终端 |
| `⌘W` | 关闭当前会话视图 | `⌘L` | 聚焦输入框 |
| `⌘⇧C` | 复制最后一条回复 | `⌘,` | 打开设置 |

## 架构与多 CLI 兼容

Electron 主进程为每个 CLI 实现 `AgentProvider`，由 `AgentRegistry` 按 CLI、会话与审批路由。各适配器把历史记录与实时事件投影为同一套 ZCode `ConversationRow`，经统一 IPC 推送至渲染进程，实现共用时间线、侧边栏与输入框。

| CLI | 历史会话 | 实时对话 |
| --- | --- | --- |
| Claude Code | Agent SDK `listSessions` / `getSessionMessages` | Agent SDK `query()`，审批走 `canUseTool` |
| Codex | `codex app-server` JSON-RPC（`thread/list` 等） | 共享 `codex app-server`，处理会话与审批事件 |
| Antigravity | 读取本地 transcript 与 SQLite 元数据 | 普通会话走 `agy acp --stdio`，经会话级 loopback MCP 接入 HCode 委派与记忆工具；受限研究走 `agy -p` stream-json |

### 目录结构

```text
src/main/          Electron 主进程
  agents/          CLI 适配器（claude / codex / agy）、公共投影器与额度解析
  collaboration/   多 AI 协作、专家评审与隔离代码交付
  invocations/     普通对话跨 AI 委派调用管理
  memory/          本机长期记忆库
  remoteControl/   手机远程操控服务
  sessions/        会话运行态、统计与受限运行时
src/preload/       contextBridge 暴露 window.hcode（通道白名单见 src/shared/ipc.ts）
src/shared/        主 / 渲染进程共用类型、CLI 描述与 IPC 契约
src/renderer/
  app/             HCode 界面（外壳、侧边栏、时间线、终端、协作、设置等）
  zcode/           复刻自 ZCode 的组件与样式（含 HCode shim）
vendor/            ZCode 共享包与类型桩
docs/              设计方案与开发文档
```

接入新 CLI：在 `src/main/agents/` 实现 `AgentProvider` 并投影为 `ConversationRow`，在 `src/shared/agents.ts` 补充描述并在主进程注册即可复用现有界面。

## 文档索引

- [开发与安装规范](docs/development.md)
- [HTools MCP 接入说明](docs/htools-mcp.md)
- [多 AI 协作技术方案](docs/HCode-多AI协作技术方案与实施计划.md)
- [远程操控部署与验收指南](docs/HCode-远程操控-服务器部署与验收指南.md)

## 许可

Apache-2.0。复制自 ZCode 的代码保留原许可，见 [NOTICE.md](NOTICE.md)。
