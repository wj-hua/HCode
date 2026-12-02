# 接入 HTools MCP

HTools 提供本机只读查询（token 用量、AI 进程、已保存待办、ADB/HDC 设备等）。路径保存在各 CLI 各自的 MCP 配置中，不内置于 HCode。

## 前置步骤

先在本机构建 HTools（例如在 HTools 目录执行 `swift build -c release`），确认生成的可执行文件存在且可执行。

## 配置方式

### Claude Code / Codex

1. 在 HCode 中选择任意项目，打开「设置 → MCP 与技能」。
2. 分别选择 Claude 与 Codex，新增命令类型的 MCP 服务器（已有同名配置先确认避免覆盖）：
   - 名称：`htools`
   - 命令：本机 HTools 可执行文件的绝对路径
   - 参数：`--mcp`
   - 范围：用户
3. 保存后重启 HCode 或对应会话即可测试（如询问「今天 Codex 用了多少 token？」；普通权限模式下可能弹出工具审批）。

### Antigravity

Antigravity 的 MCP 不通过 HCode 设置页管理，使用 CLI 配置：

```bash
agy mcp list
agy mcp add htools -- <HTools可执行文件的绝对路径> --mcp
```

> 协作研究、只读委派及文件范围受限任务使用隔离工具集，不会因普通会话配置而开放 HTools。

## 排查说明

- 若清理构建目录或移动了可执行文件，需重新构建并在各 CLI 的 MCP 配置中更新路径后重启会话。
- 状态检查：Claude 可在设置页查看连接状态或运行 `claude mcp list`；Codex 设置页的「已配置」仅表示配置已启用，需结合会话报错或 `codex mcp list` 确认连接。
- HTools 仅读取本机可访问记录，token 统计不等于账单；待办仅含已保存项；设备桥接异常时设备列表可能为空。
