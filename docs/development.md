# HCode 项目约定

## 本机打包与安装

- 用户要求重新安装或更新本机 App 时，统一使用 `pnpm install:app`，固定安装到 `/Applications/HCode.app`。流程和故障恢复见 [README](../README.md#使用)。
- 执行安装前确认用户已授权更新应用；安装会正常退出 HCode。必须从 HCode 进程树之外运行，不能从其内置终端或代理直接退出自己的宿主。
- 仅开发或校验打包时使用 `pnpm install:app --verify-only`；需要分发 DMG 时使用 `pnpm dist`。
- 不自行复制安装目录，不创建按日期或任务命名的裸 `.app` 备份；统一安装脚本只保留最近 2 份 ZIP，并清理本次临时产物。
- 不批量清理历史 App、副本、备份或会话资料；旧目录的清理需单独确认范围。安装脚本报告恢复失败时，保留其恢复目录与压缩备份。

## 安装脚本验证

- 修改安装流程时，运行 `pnpm exec vitest run scripts/install-app`，覆盖隔离目录中的真实文件复制、压缩备份和失败恢复。
- 修改构建或打包连接时，另运行 `pnpm install:app --verify-only`。没有明确安装要求时，不以验证为由替换正式 App。
