// GWorkLoop 排查会话授权。每次只选一个已添加项目，修复权限默认关闭且须单独勾选。
import { useState } from "react";
import { Button } from "@/components/ui/button.js";
import type { InvestigationConfig, InvestigationStatus } from "@hcode/shared/investigations";
import type { Project } from "@hcode/shared/types";
import { hcode } from "../bridge";
import { apiField } from "./apiModelDraft";
import { grantAction, GrantSection, GrantToken, useLocalGrant, type GrantChannels } from "./LocalGrant";

const CHANNELS: GrantChannels<InvestigationConfig, InvestigationStatus, Project[]> = {
  status: () => hcode.invoke("investigation:status"),
  options: async () => (await hcode.invoke("projects:list")).filter(project => project.exists && !project.purpose),
  async enable(config) {
    const { token, ...status } = await hcode.invoke("investigation:enable", config);
    return { status, token };
  },
  revoke: () => hcode.invoke("investigation:revoke"),
  errors: { read: "无法读取授权或项目，请重试。", enable: "未能确认启用，请刷新状态并检查项目目录和本机权限。" },
};

function GrantForm({ projects, pending, enable }: {
  projects: Project[];
  pending: boolean;
  enable: (config: InvestigationConfig) => void;
}) {
  const [projectPath, setProjectPath] = useState("");
  const [allowFix, setAllowFix] = useState(false);
  if (!projects.length) return <p>请先在侧栏添加本地项目。</p>;
  return (
    <div className="space-y-3">
      <label className="block min-w-0 space-y-1">
        <span>授权项目</span>
        <select className={apiField} value={projectPath} disabled={pending} onChange={event => setProjectPath(event.target.value)}>
          <option value="">请选择一个已添加的项目</option>
          {projects.map(project => <option key={project.path} value={project.path}>{project.name} · {project.path}</option>)}
        </select>
      </label>
      <label className="flex items-start gap-2">
        <input type="checkbox" className="mt-1" checked={allowFix} disabled={pending} onChange={event => setAllowFix(event.target.checked)} />
        <span>同时允许修复。Codex 可在项目内写入，需要审批的操作仍由你在 HCode 会话中决定。</span>
      </label>
      <Button type="button" className={grantAction} disabled={pending || !projectPath}
        onClick={() => enable({ projectPath, allowFix })}>启用排查会话</Button>
    </div>
  );
}

export function GWorkLoopInvestigation() {
  const grant = useLocalGrant(CHANNELS);
  const { view, pending, change } = grant;
  return (
    <GrantSection title="GWorkLoop 排查会话授权" grant={grant} description={
      "任何持有令牌的本机程序都能在所选项目中发起 Codex 会话，会消耗 Codex 额度。默认只读，提权请求会被拒绝，最多同时运行一条。" +
      "只能续接本次授权内成功的会话，不能读取其他会话或项目。撤销、移除该项目或退出 HCode 后令牌失效，并中断运行中的排查。"}>
      {view?.enabled && (
        <div key={view.status.revision} className="space-y-2 break-all rounded-lg border border-border/60 bg-surface p-3">
          <p className="font-medium">{view.status.projectPath}</p>
          <p>{view.status.allowFix ? "允许只读排查和修复" : "仅允许只读排查"}</p>
          <p className="select-text font-mono text-ui-xs">Socket：{view.status.socket}</p>
          <GrantToken label="排查令牌：" token={view.token} />
        </div>
      )}
      {view && !view.enabled && <GrantForm projects={view.options} pending={pending} enable={config => void change(config)} />}
    </GrantSection>
  );
}
