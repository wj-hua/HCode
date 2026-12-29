# HCode 与 DeepSeek Harness 桥接

桥接插件 0.1.5 已在 macOS 的 DeepSeek Harness `0.4.0-rc.1` 隔离 Web 配置中验证，并保留 0.2.2-rc.5 的模型目录接口。插件依赖宿主内部的会话、模型和任务服务，升级后应重新验证。要沿用桌面上的预设、渠道和其他插件，请将桥接装到同一个 desktop 配置中。单独的 web 配置仅用于隔离测试。

## 安装前

安装会改变当前用户的 Harness 插件配置。先核对目标配置、备份并正常退出 Harness。请只在信任当前 macOS 账户下其他进程时启用。桥接的套接字仅限本机当前用户，**该账户下的其他程序也能读取会话、投递消息或停止任务**。插件不提供独立的应用配对。默认地址目录为 `~/.dsh/hcode`，有 `DSH_HOME` 时使用该目录下的 `hcode`。同目录下最后启动的桥接实例接收新连接，使用前请在 HCode 核对 PID。

## 打包及启用

在 HCode 仓库根目录执行打包。将生成的压缩包保存在稳定位置，Harness 的依赖配置可能保留此路径。已取得压缩包时可直接使用其绝对路径。

```sh
mkdir -p release
(cd plugins/hcode-harness && npm pack --ignore-scripts --pack-destination ../../release)
```

确认要改变 desktop 配置后，使用应用自带的 CLI 安装本地包。随后重新启动 Harness，再在 HCode 的「设置 → 模型与 CLI」刷新检测。

```sh
cli="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"
"$cli" plugin --profile desktop add "$PWD/release/dsh-hcode-bridge-0.1.5.tgz"
```

## 使用与限制

- 在相同项目目录下打开已有会话即可观察。HCode 读取用户文字、图片、回复、工具参数和结果、任务状态与最近输出。工具内容可能含敏感数据，开启 HCode 远程操控后，已授权设备也可查看。PID 指运行桥接的宿主进程，任务用原生 Job ID 标识。
- 0.1.4 起，用户消息和插话中的图片按原顺序显示。重开会话时从 Harness 附件库恢复，无需重发。缺失、格式不支持、单图超过 20 MiB 或同一条消息图片的 Base64 总量超出 30 MiB 时，无法显示的图片会有提示。只回传用户发送的图片，不读取工具或系统消息中的图片。
- 0.1.5 起支持在 HCode 发起的 Harness 普通回合里调用 HCode 委派工具。需在 HCode 开启 AI 委派。工具仅绑定本轮请求和本机连接，原生只读会话仅允许严格只读委派。收到的子任务使用原生工具和审批，不能递归委派。原生桌面自行发起的消息不会挂载 HCode 工具。
- 桥接会同步步骤、等待响应、思考、准备调用工具和正文输出状态，不转发推理内容。输出 Token 数以宿主实际回报为准，按请求累计，不估算。未收到思考信号时显示等待。通过 HCode 应用内目录安装的插件，更新 HCode 后需重启 Harness 加载新版本。
- Harness 0.4 的前台命令结果显示在会话工具卡片中。脱离前台运行的任务显示在后台任务列表中。
- 模型列表优先读取 `models.catalog`。只有宿主未注册此接口时才尝试旧版 `session.modelCatalog`。查询取消、鉴权失败或渠道错误不会触发旧接口重试。
- 默认仅允许向工作区或只读会话发送。权限菜单显示连接时的预设和权限。核对宿主权限后，可在输入框单独选择「允许高权限会话」，也可在「设置 → 模型与 CLI → DeepSeek Harness」设为默认，供新建或重新打开的会话使用。每次发送都重新核对，HCode 不改写原权限。审批、原生提问及归档请在 Harness 操作。
- 打开历史和断开观察不会重发提示。断线、写锁冲突或原会话仍在运行时，先在 Harness 核实原任务状态。不会自动切换到另一渠道或另建替代会话。自定义 API 独立运行，不加载本插件。
- HCode 不启用、停用或修改第三方插件。其他插件的界面、仅客户端可用的功能和专属命令不会自动出现在 HCode 中。

## 验证

在仓库根目录执行以下测试。集成用例需要本机安装 Harness 和 npm。测试将插件打包并离线安装到临时 Web 配置，使用本地模拟模型验证进程 PID、模型目录、前台工具结果、后台任务输出与完成状态、重启后同一 ID 续聊和项目隔离。测试不读取用户的 desktop 配置，不验证第三方插件联动。

```sh
pnpm exec vitest run scripts/harness-bridge.test.mjs src/main/agents/__tests__/gateway.test.ts
HCODE_TEST_DSH=1 pnpm exec vitest run src/main/agents/__tests__/{harness,bidirectional}.integration.test.ts
```
