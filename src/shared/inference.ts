// 桌面偏好设置专用契约。授权只驻留主进程，令牌仅在启用成功时交付一次。
export const DEFAULT_INFERENCE_LIMIT = 5;
export const MAX_INFERENCE_LIMIT = 100;

export interface InferenceConfig {
  selection: string;
  limit: number;
}

export interface InferenceStatus extends InferenceConfig {
  revision: string;
  remaining: number;
  socket: string;
}

export interface InferenceGrant extends InferenceStatus {
  token: string;
}
