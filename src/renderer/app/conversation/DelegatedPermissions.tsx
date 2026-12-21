// 主会话仅展示由宿主关联到本会话的待批子任务，保留原有审批 ID 与子会话身份。
import { ChevronRightIcon, ShieldCheckIcon } from "lucide-react";
import { useState } from "react";
import { invocationBelongsToSource } from "@hcode/shared/agentInvocation";
import { AGENTS } from "@hcode/shared/agents";
import type { PermissionRequestEvent } from "@hcode/shared/types";
import type { Conversation } from "../store/appStore";
import { PermissionCard } from "./PermissionCard";

type Source = Pick<Conversation, "agent" | "projectPath" | "sessionKey" | "sessionId">;

/** 手机重连后可能只有原生会话 ID，和桌面端共用归属校验。普通请求仍在对应工具行展示。 */
export function DelegatedPermissions({ source, permissions }: {
  source: Source;
  permissions: Readonly<Record<string, PermissionRequestEvent>>;
}) {
  return Object.values(permissions).map(request => {
    if (!request.delegation || !invocationBelongsToSource(request.delegation, source)) return null;
    return <DelegatedPermission key={request.interactionId} request={request} name={AGENTS[request.delegation.agent].name} workspacePath={source.projectPath} />;
  });
}

/** 原生审批卡片挂载时会聚焦第一个选项，只有用户主动展开才挂载，避免抢走主会话输入焦点。 */
function DelegatedPermission({ request, name, workspacePath }: {
  request: PermissionRequestEvent;
  name: string;
  workspacePath: string;
}) {
  // 收起后保留已填写的反馈及提交状态，宿主撤销请求时按 interactionId 一起卸载。
  const [opened, setOpened] = useState(false);
  return (
    <details className="group/approval min-w-0 rounded-xl border border-border bg-surface" onToggle={event => { if (event.currentTarget.open) setOpened(true); }}>
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-xl px-3 py-2 text-ui-base font-medium hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <ShieldCheckIcon aria-hidden="true" className="size-4 shrink-0 text-brand" />
        <span role="status" aria-live="polite" className="min-w-0 flex-1 [overflow-wrap:anywhere]">{name} 请求审批 · {request.toolName}</span>
        <ChevronRightIcon aria-hidden="true" className="size-4 shrink-0 group-open/approval:rotate-90" />
      </summary>
      {opened ? <PermissionCard request={request} workspacePath={workspacePath} /> : null}
    </details>
  );
}
