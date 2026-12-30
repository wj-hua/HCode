// GWorkLoop 排查会话的桌面授权契约，与一次性分类授权互不通用。令牌仅在启用成功时交付一次。
import type { WorkLoopCodingSource } from "./inference.js";

export interface InvestigationConfig {
  source: WorkLoopCodingSource;
  /** 桌面绑定 CLI 模型或渠道 ID/模型 ID，不对 socket 客户端开放。 */
  model: string;
  /** 新建和续接共用本次启用时选择的强度，省略时跟随原生配置。 */
  effort?: string;
  allowFix: boolean;
}

export interface InvestigationStatus extends InvestigationConfig {
  /** 仅当所选工具无法隔离只读任务时标记，旧版宿主默认支持。 */
  allowDiagnose?: false;
  revision: string;
  socket: string;
}

export interface InvestigationGrant extends InvestigationStatus {
  token: string;
}
