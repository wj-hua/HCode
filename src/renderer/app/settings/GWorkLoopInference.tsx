// 本机 API 分类授权的渠道选择与状态展示。授权状态和令牌展示由 LocalGrant 统一管理。
import { useState } from "react";
import { Button } from "@/components/ui/button.js";
import type { ApiChannel } from "@hcode/shared/apiChannels";
import {
  DEFAULT_INFERENCE_LIMIT, MAX_INFERENCE_LIMIT, type InferenceConfig, type InferenceStatus,
} from "@hcode/shared/inference";
import { hcode } from "../bridge";
import { apiField } from "./apiModelDraft";
import { grantAction, GrantSection, GrantToken, useLocalGrant, type GrantChannels } from "./LocalGrant";

const CHANNELS: GrantChannels<InferenceConfig, InferenceStatus, ApiChannel[]> = {
  status: () => hcode.invoke("inference:status"),
  options: () => hcode.invoke("channels:list"),
  async enable(config) {
    const { token, ...status } = await hcode.invoke("inference:enable", config);
    return { status, token };
  },
  revoke: () => hcode.invoke("inference:revoke"),
  errors: { read: "无法读取授权或渠道，请重试。", enable: "未能确认启用，请刷新状态并检查模型和本机权限。" },
};

function GrantForm({ channels, pending, enable }: {
  channels: ApiChannel[];
  pending: boolean;
  enable: (config: InferenceConfig) => void;
}) {
  const [selection, setSelection] = useState("");
  const [amount, setAmount] = useState(String(DEFAULT_INFERENCE_LIMIT));
  const limit = Number(amount);
  const valid = Number.isInteger(limit) && limit >= 1 && limit <= MAX_INFERENCE_LIMIT;
  if (!channels.length) return <p>请先在「管理模型提供商」中添加 API 渠道和模型。</p>;
  return (
    <div className="flex flex-wrap items-end gap-3">
      <label className="min-w-0 flex-[2_1_13rem] space-y-1">
        <span>渠道与模型</span>
        <select className={apiField} value={selection} disabled={pending} onChange={event => setSelection(event.target.value)}>
          <option value="">请选择已配置的模型</option>
          {channels.map(channel => (
            <optgroup key={channel.id} label={channel.name + " · " + channel.id}>
              {channel.models.map(model => (
                <option key={model} value={channel.id + "/" + model}>{channel.id} / {model}</option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>
      <label className="w-32 space-y-1">
        <span>本次次数（1–{MAX_INFERENCE_LIMIT}）</span>
        <input className={apiField} type="number" min={1} max={MAX_INFERENCE_LIMIT} step={1} value={amount}
          aria-invalid={!valid} disabled={pending} onChange={event => setAmount(event.target.value)} />
      </label>
      <Button type="button" className={grantAction} disabled={pending || !valid || !selection}
        onClick={() => enable({ selection, limit })}>启用分类推理</Button>
      {!valid && <p role="alert" className="text-destructive">请输入 1 至 {MAX_INFERENCE_LIMIT} 的整数。</p>}
    </div>
  );
}

export function GWorkLoopInference() {
  const grant = useLocalGrant(CHANNELS);
  const { view, pending, change } = grant;
  return (
    <GrantSection title="GWorkLoop 推理授权" grant={grant} description={
      "任何持有令牌的本机程序都能向所选模型发送证据进行分类，可能产生费用。每次发起即扣一次，最多同时运行一条，限时 60 秒。" +
      "不提供工具、会话历史或 API 密钥。撤销、修改该渠道或退出 HCode 后令牌失效。"}>
      {view?.enabled && (
        <div key={view.status.revision} className="space-y-2 break-all rounded-lg border border-border/60 bg-surface p-3">
          <p className="font-medium">{view.status.selection} · 剩余 {view.status.remaining} / {view.status.limit} 次</p>
          <p className="select-text font-mono text-ui-xs">GWORKLOOP_HCODE_SOCKET={view.status.socket}</p>
          <GrantToken label="GWORKLOOP_HCODE_TOKEN=" token={view.token} />
        </div>
      )}
      {view && !view.enabled && <GrantForm channels={view.options} pending={pending} enable={config => void change(config)} />}
    </GrantSection>
  );
}
