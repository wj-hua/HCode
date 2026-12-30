// 轻量分类按来源独立选模型。明确提示 agy 原生会话留存，避免定时分析积累聊天记录。
import { ScanText } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { INFERENCE_SOURCES, type InferenceConfig, type InferenceStatus } from "@hcode/shared/inference";
import { hcode } from "../bridge";
import { WorkLoopModelPicker } from "./WorkLoopModelPicker";
import { WorkLoopEffortSummary } from "./WorkLoopEffort";
import { grantAction, GrantSection, GrantToken, useLocalGrant, type GrantChannels } from "./LocalGrant";

const CHANNELS: GrantChannels<InferenceConfig, InferenceStatus> = {
  status: () => hcode.invoke("inference:status"),
  async enable(config) {
    const { token, ...status } = await hcode.invoke("inference:enable", config);
    return { status, token };
  },
  revoke: () => hcode.invoke("inference:revoke"),
  errors: { read: "无法读取分析状态，请重试。", enable: "无法确认启用，请刷新状态并检查模型、推理强度和本机权限。" },
};

export function GWorkLoopInference() {
  const grant = useLocalGrant(CHANNELS);
  const { view, pending, change } = grant;
  return (
    <GrantSection title="轻量分析" icon={ScanText} grant={grant}
      description="单次分析消息并分类，不创建 HCode 会话。消息会发往所选模型，使用对应账号的额度。">
      {view?.enabled && (
        <div key={view.status.revision} className="space-y-2 break-all rounded-lg border border-border/60 bg-surface p-3">
          <p className="font-medium">{INFERENCE_SOURCES[view.status.source]} · {view.status.selection}</p>
          <WorkLoopEffortSummary source={view.status.source} effort={view.status.effort} />
          <p className="select-text font-mono text-ui-xs">GWORKLOOP_HCODE_SOCKET={view.status.socket}</p>
          <GrantToken label="GWORKLOOP_HCODE_TOKEN=" token={view.token} />
        </div>
      )}
      {view && !view.enabled && (
        <WorkLoopModelPicker task="analysis" sources={INFERENCE_SOURCES} pending={pending}>
          {(source, selection, effort) => (
            <div className="flex w-full flex-wrap items-center justify-end gap-2">
              <p className="min-w-0 flex-[1_1_14rem] text-ui-xs leading-relaxed text-foreground/85">
                {source === "api" ? "使用模型提供商中配置的渠道。" : "使用本机已登录的 CLI，无需另配 API 密钥。"}
              </p>
              <Button type="button" size="sm" className={grantAction} disabled={pending || !selection}
                onClick={() => void change({ source, selection, ...(effort ? { effort } : {}) })}>启用轻量分析</Button>
            </div>
          )}
        </WorkLoopModelPicker>
      )}
      <p className="text-ui-xs leading-relaxed text-foreground/85">
        agy 初始化时会在本机留下原生会话文件，定时分析容易堆积记录。轻量分析暂不支持 agy，编码重任务仍可选。
      </p>
    </GrantSection>
  );
}
