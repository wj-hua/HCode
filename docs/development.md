# HCode 项目约定

## 本机打包与安装

- 用户要求重新安装或更新本机 App 时，统一使用 `pnpm install:app`，固定安装到 `/Applications/HCode.app`。
- 执行安装前确认用户已授权更新应用；安装会正常退出 HCode。必须从 HCode 进程树之外运行，不能从其内置终端或代理直接退出自己的宿主。
- 仅开发或校验打包时使用 `pnpm install:app --verify-only`（只构建、校验并清理临时产物，不退出或替换正式应用）；`pnpm install:app --help` 查看说明；需要分发 DMG 时使用 `pnpm dist`。
- 不自行复制安装目录，不创建按日期或任务命名的裸 `.app` 备份或自定义 `release/<任务名>` 安装目录，以免系统搜索重复收录。
- 不批量清理历史 App、副本、备份或会话资料；`release` 副本、`HCode-Updates` 和 `HCode-update-backups` 等历史目录的清理需单独确认范围。

### 安装流程与故障恢复

- **临时打包与校验**：脚本在 `~/Library/Caches/HCode-installer.noindex` 内临时打包，校验应用标识、版本、文件内容、权限与链接后，正常退出 HCode 并替换 `/Applications/HCode.app`。退出失败不会强杀进程；替换或落盘校验失败会自动恢复安装前状态，恢复失败时会输出保留的恢复目录。
- **备份策略**：旧版仅以 ZIP 保存在 `~/Library/Application Support/HCode-install-backups`，成功安装后保留最近 2 份，并清理本次临时产物；应用用户资料及原生 CLI 会话不参与复制、删除或迁移。
- **并发锁与强制中断**：安装使用跨工作区的 `install.lock` 防止同时替换。若因强制中断提示已有锁，先确认锁文件中的 PID 已结束再删除锁文件，切勿在安装进行时删锁。中断可能遗留 `.noindex` 暂存目录，应先核对正式 App 是否完整，并按恢复目录或 ZIP 备份恢复，勿直接批量删除。

## 安装脚本验证

- 修改安装流程时，运行 `pnpm exec vitest run scripts/install-app`，覆盖隔离目录中的真实文件复制、压缩备份和失败恢复。
- 修改构建或打包连接时，另运行 `pnpm install:app --verify-only`。没有明确安装要求时，不以验证为由替换正式 App。
