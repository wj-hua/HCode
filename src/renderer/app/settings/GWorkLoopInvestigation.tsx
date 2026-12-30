// 编码任务按请求指定项目。此处只配置编码来源、模型和可否修复，不读取或保存项目目录。
import { CodeXml } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button.js";
import { agyReadOnlySupported } from "@hcode/shared/agyModels";
import { CODING_SOURCES, type WorkLoopCodingSource } from "@hcode/shared/inference";
import type { InvestigationConfig, InvestigationStatus } from "@hcode/shared/investigations";
import { hcode } from "../bridge";
import { useAppStore } from "../store/appStore";
import { WorkLoopModelPicker } from "./WorkLoopModelPicker";
import { WorkLoopEffortSummary } from "./WorkLoopEffort";
import { grantAction, GrantSection, useLocalGrant, type GrantChannels } from "./LocalGrant";

const CHANNELS: GrantChannels<InvestigationConfig, InvestigationStatus> = {
  status: () => hcode.invoke("investigation:status"),
  enable: config => hcode.invoke("investigation:enable", config),
  revoke: () => hcode.invoke("investigation:revoke"),
  errors: { read: "无法读取排查状态，请重试。", enable: "无法确认启用，请刷新状态并检查编码模型、推理强度和本机权限。" },
};

const API_NOTICE = "所读项目内容会发送至所选 API 渠道。可列目录和读取文件，不能执行命令。";

/** 仅在已经读到 agy 安装信息时提示版本限制，实际启用范围始终由主进程复核。 */
function GrantForm({ source, model, effort, pending, enable }: {
  source: WorkLoopCodingSource;
  model: string;
  effort?: string;
  pending: boolean;
  enable: (config: InvestigationConfig) => void;
}) {
  const [allowFix, setAllowFix] = useState(false);
  const agy = useAppStore(state => state.agentStatuses?.find(status => status.kind === "agy"));
  const repairOnly = source === "agy" && agy?.found && !agyReadOnlySupported(agy.version, hcode.platform);
  const disabled = pending || !model || (repairOnly && !allowFix);
  const fixHint = source === "api" ? "确认修复后，写入和删除文件仍需逐次审批。" : "每次修复都需在 HCode 确认目标目录和任务。";
  return (
    <>
      {source === "api" && <p className="w-full leading-relaxed text-foreground/85">{API_NOTICE}</p>}
      {repairOnly && (
        <p role="status" className="w-full leading-relaxed">
          当前 agy 版本无法保证只读。若要只读排查，请切换编码来源。
        </p>
      )}
      <div className="flex w-full flex-wrap items-center justify-between gap-3">
        <label className="flex min-w-0 flex-[1_1_16rem] items-start gap-2 leading-relaxed">
          <input type="checkbox" className="mt-1" checked={allowFix} disabled={pending} onChange={event => setAllowFix(event.target.checked)} />
          <span>{repairOnly ? "允许修复" : "同时允许修复"}。{fixHint}</span>
        </label>
        <Button type="button" size="sm" className={grantAction} disabled={disabled}
          onClick={() => enable({ source, allowFix, model, ...(effort ? { effort } : {}) })}>启用排查会话</Button>
      </div>
    </>
  );
}

/** 已启用后使用握手返回的能力，避免本机 CLI 刷新导致界面错误显示为支持只读。 */
function permissionLabel(status: InvestigationStatus) {
  if (status.allowDiagnose === false) return "仅支持经确认的修复";
  return status.allowFix ? "允许只读排查，修复需逐次确认" : "仅允许只读排查";
}

export function GWorkLoopInvestigation() {
  const grant = useLocalGrant(CHANNELS);
  const { view, pending, change } = grant;
  return (
    <GrantSection title="编码重任务" icon={CodeXml} grant={grant}
      description="调用方指定项目目录。默认只读排查，修复需单独开启并逐次确认。续接时沿用原会话模型。">
      {view?.enabled && (
        <div key={view.status.revision} className="space-y-2 break-all rounded-lg border border-border/60 bg-surface p-3">
          <p className="font-medium">{CODING_SOURCES[view.status.source]} · {view.status.model}</p>
          <WorkLoopEffortSummary source={view.status.source} effort={view.status.effort} />
          {view.status.source === "api" && <p>{API_NOTICE}</p>}
          <p>{permissionLabel(view.status)}，仅可续接同一项目内本次启用后成功的会话。</p>
        </div>
      )}
      {view && !view.enabled && (
        <WorkLoopModelPicker task="coding" sources={CODING_SOURCES} pending={pending}>
          {(source, model, effort) => (
            <GrantForm source={source} model={model} effort={effort} pending={pending} enable={config => void change(config)} />
          )}
        </WorkLoopModelPicker>
      )}
    </GrantSection>
  );
}
