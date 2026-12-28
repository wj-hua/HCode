// 单个 API 提供商的新增与编辑。只有显式探测才访问端点，编辑期间不把凭据写入全局状态。
import { useState } from "react";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { API_PROTOCOLS, type ApiChannel, type ApiModel } from "@hcode/shared/apiChannels";
import { Button } from "@/components/ui/button.js";
import { hcode } from "../bridge";
import { errorMessage } from "../store/appStore";
import { ApiModelPicker } from "./ApiModelPicker";
import { ApiModelRows } from "./ApiModelRows";
import { apiField, editableModels, offlineModels, presetDraft, presets } from "./apiModelDraft";

interface Props {
  current?: ApiChannel;
  channels: ApiChannel[];
  onCancel: () => void;
  onSaved: (items: ApiChannel[]) => Promise<void>;
}
export function ApiProviderEditor({ current, channels, onCancel, onSaved }: Props) {
  const [draft, setDraft] = useState(() => current ?? presetDraft(""));
  const [preset, setPreset] = useState("");
  const offline = offlineModels(draft, preset);
  const [source, setSource] = useState<"online" | "offline">("online");
  const [models, setModels] = useState<ApiModel[]>(() => editableModels(draft));
  const [catalog, setCatalog] = useState<string[]>();
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");

  /** 切换密钥接收方时清空凭据和旧模型，避免把上一家渠道的设置带过去。 */
  function choose(id: string) {
    setPreset(id);
    setSecret("");
    setModels([]);
    setError("");
    setDraft(presetDraft(id));
  }

  /** 探测不依赖未完成的手动行。更新列表前保持原草稿，保存时统一校验。 */
  async function submit(action: "discover" | "save") {
    if (busy) return;
    setError("");
    if (!current && channels.some((channel) => channel.id === draft.id))
      return setError("提供商 ID 已存在，请更换 ID 或返回列表编辑");
    if (!draft.id || !draft.baseURL.trim()) return setError("请填写提供商 ID 和基础 URL");
    if (!current && !secret.trim()) return setError("请输入 API Key");
    const rows = action === "save" ? models : [];
    const ids = rows.map((item) => item.id);
    if (action === "save" && (!ids.length || ids.includes("") || new Set(ids).size !== ids.length))
      return setError("请至少添加一个模型，模型 ID 不能为空或重复");
    const input = { ...draft, name: draft.name.trim() || draft.id, models: ids, options: rows, apiKey: secret || undefined };
    setBusy(action);
    try {
      if (action === "discover") {
        setSource("online");
        setCatalog(await hcode.invoke("channels:discover", input));
      } else {
        const items = await hcode.invoke("channels:save", input);
        setSecret("");
        await onSaved(items);
      }
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy("");
    }
  }
  return (
    <fieldset className="min-w-0 space-y-4 text-ui-sm" disabled={!!busy}>
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="icon" aria-label="返回提供商列表" onClick={onCancel}>
          <ArrowLeft />
        </Button>
        <h3 className="text-ui-base font-semibold">{current ? "编辑模型提供商" : "添加模型提供商"}</h3>
      </div>
      <fieldset className="min-w-0 space-y-3" disabled={!!catalog}>
        {!current && (
          <label className="block space-y-1">
            <span>接入方式</span>
            <select className={apiField} value={preset} onChange={(event) => choose(event.target.value)}>
              <option value="">自定义模型 API</option>
              <optgroup label="内置模板">
                {presets.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name === item.id ? item.id : item.name + " · " + item.id}
                  </option>
                ))}
              </optgroup>
            </select>
          </label>
        )}
        <ProviderFields draft={draft} existing={!!current} change={setDraft} secret={secret} setSecret={setSecret} />
        <p className="text-ui-xs text-foreground-subtle">
          {current && "密钥留空沿用已保存的密钥。"}获取可用模型会向上方地址发送密钥，请核对域名和服务区域。
        </p>
        <div className="flex flex-wrap justify-end gap-2">
          {offline && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setError("");
                setSource("offline");
                setCatalog(offline);
              }}
            >
              从模板选择（{offline.length}）
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={() => void submit("discover")}>
            <RefreshCw className={busy === "discover" ? "animate-spin motion-reduce:animate-none" : ""} />
            {busy === "discover" ? "获取中…" : "获取可用模型"}
          </Button>
        </div>
      </fieldset>
      {catalog ? (
        <ApiModelPicker
          models={models}
          catalog={catalog}
          offline={source === "offline"}
          onClose={(rows) => {
            if (rows) setModels(rows);
            setCatalog(undefined);
          }}
        />
      ) : (
        <ApiModelRows models={models} onChange={setModels} />
      )}
      {error && (
        <p role="alert" className="break-words text-destructive">
          {error}
        </p>
      )}
      {!catalog && (
        <div className="sticky bottom-0 flex justify-end gap-2 border-t border-border/60 bg-background py-3">
          <Button variant="outline" onClick={onCancel}>
            取消
          </Button>
          <Button onClick={() => void submit("save")}>{busy === "save" ? "保存中…" : "保存提供商"}</Button>
        </div>
      )}
    </fieldset>
  );
}

interface Fields {
  draft: ApiChannel;
  existing: boolean;
  change: (item: ApiChannel) => void;
  secret: string;
  setSecret: (value: string) => void;
}
function ProviderFields({ draft, existing, change, secret, setSecret }: Fields) {
  return (
    <>
      <div className="grid grid-cols-2 gap-3">
        <label className="space-y-1">
          <span>提供商 ID</span>
          <input
            className={apiField}
            disabled={existing}
            placeholder="例如 gateway"
            value={draft.id}
            onChange={(event) => change({ ...draft, id: event.target.value.trim() })}
          />
        </label>
        <label className="space-y-1">
          <span>提供商名称</span>
          <input
            className={apiField}
            placeholder="默认使用 ID"
            value={draft.name}
            onChange={(event) => change({ ...draft, name: event.target.value })}
          />
        </label>
        <label className="space-y-1">
          <span>API 协议</span>
          <select
            className={apiField}
            disabled={existing}
            value={draft.protocol}
            onChange={(event) => change({ ...draft, protocol: event.target.value as ApiChannel["protocol"] })}
          >
            {Object.entries(API_PROTOCOLS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1">
          <span>基础 URL（含版本）</span>
          <input
            className={apiField}
            disabled={existing}
            placeholder={draft.protocol === "gemini" ? "https://example.com/v1beta" : "https://example.com/v1"}
            value={draft.baseURL}
            onChange={(event) => {
              setSecret("");
              change({ ...draft, baseURL: event.target.value });
            }}
          />
        </label>
      </div>
      {existing && <p className="text-ui-xs text-foreground-subtle">地址和协议已绑定历史会话，切换服务请新建提供商。</p>}
      <label className="block space-y-1">
        <span>API Key</span>
        <input
          className={apiField}
          type="password"
          autoComplete="new-password"
          placeholder={existing ? "留空沿用已保存密钥" : "仅保存在本机"}
          value={secret}
          onChange={(event) => setSecret(event.target.value)}
        />
      </label>
    </>
  );
}
