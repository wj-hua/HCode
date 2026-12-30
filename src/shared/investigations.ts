// GWorkLoop 排查会话的桌面授权契约，与一次性分类授权互不通用。令牌仅在启用成功时交付一次。
export interface InvestigationConfig {
  projectPath: string;
  allowFix: boolean;
}

export interface InvestigationStatus extends InvestigationConfig {
  revision: string;
  socket: string;
}

export interface InvestigationGrant extends InvestigationStatus {
  token: string;
}
