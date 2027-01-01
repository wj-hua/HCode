// 桌面提供商编辑表单。密钥与确认仅属于当前编辑器，切换页面即释放。
import { ArrowLeft, RefreshCw } from "lucide-react";
import { API_PROTOCOLS, type ApiChannel } from "@hcode/shared/apiChannels";
import { Button } from "@/components/ui/button.js";
import { HttpProviderConfirmation } from "./HttpProviderConfirmation";
import { ApiModelPicker } from "./ApiModelPicker";
import { ApiModelRows } from "./ApiModelRows";
import { apiField, offlineModels, presets } from "./apiModelDraft";
import { useApiProviderEditor, type ProviderEditorProps } from "./useApiProviderEditor";

export function ApiProviderEditor(props: ProviderEditorProps) {
  const { current, onCancel } = props;
  const {
    draft, changeDraft, preset, choose, secret, setSecret, models, setModels,
    catalog, offline, showTemplate, closeCatalog, busy, error, submit,
    insecure, pending, confirmHttp, cancelHttp,
  } = useApiProviderEditor(props);
  const template = offlineModels(draft, preset);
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
        <ProviderFields draft={draft} existing={!!current} change={changeDraft} secret={secret} setSecret={setSecret} />
        <p className="text-ui-xs text-foreground-subtle">
          {current && "密钥留空沿用已保存的密钥。"}
          {insecure
            ? "HTTP 会明文传输 API Key 和对话内容，请仅在可信内网中使用。"
            : "获取可用模型会向上方地址发送密钥，请核对域名和服务区域。"}
        </p>
        <div className="flex flex-wrap justify-end gap-2">
          {template && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => showTemplate(template)}
            >
              从模板选择（{template.length}）
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={(event) => void submit("discover", event.currentTarget)}>
            <RefreshCw className={busy === "discover" ? "animate-spin motion-reduce:animate-none" : ""} />
            {busy === "discover" ? "获取中…" : "获取可用模型"}
          </Button>
        </div>
      </fieldset>
      {catalog ? (
        <ApiModelPicker
          models={models}
          catalog={catalog}
          offline={offline}
          onClose={closeCatalog}
        />
      ) : (
        <ApiModelRows models={models} onChange={setModels} />
      )}
      {pending && (
        <HttpProviderConfirmation pending={pending} onCancel={cancelHttp} onConfirm={confirmHttp} />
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
          <Button onClick={(event) => void submit("save", event.currentTarget)}>{busy === "save" ? "保存中…" : "保存提供商"}</Button>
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
            onChange={(event) => change({ ...draft, baseURL: event.target.value })}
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
