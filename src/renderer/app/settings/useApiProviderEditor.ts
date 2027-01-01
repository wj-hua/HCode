// 单次编辑的草稿、HTTP 确认与提交状态。密钥仅在本次编辑中持有，实际网络与存储由主进程负责。
import { useState } from "react";
import { providerEndpoint, type ApiChannel, type ApiModel } from "@hcode/shared/apiChannels";
import { hcode } from "../bridge";
import { errorMessage } from "../store/appStore";
import { editableModels, presetDraft } from "./apiModelDraft";
import type { HttpConfirmation } from "./HttpProviderConfirmation";

export interface ProviderEditorProps {
  current?: ApiChannel;
  channels: ApiChannel[];
  onCancel: () => void;
  onSaved: (items: ApiChannel[]) => Promise<void>;
}

/** 新建时按完整地址确认，编辑已有渠道时沿用主进程绑定的地址与协议。 */
export function useApiProviderEditor({ current, channels, onSaved }: ProviderEditorProps) {
  const [draft, setDraft] = useState(() => current ?? presetDraft(""));
  const [preset, setPreset] = useState("");
  const [offline, setOffline] = useState(false);
  const [models, setModels] = useState<ApiModel[]>(() => editableModels(draft));
  const [catalog, setCatalog] = useState<string[]>();
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState<HttpConfirmation>();
  const [confirmedHttpURL, setConfirmedHttpURL] = useState<string>();
  const endpoint = providerEndpoint(draft.baseURL);

  /** 编辑地址或切换模板后，即使再改回原地址，也要重新输入密钥并确认。 */
  function changeDraft(next: ApiChannel, reset = false) {
    if (reset || next.baseURL !== draft.baseURL) {
      setSecret("");
      setConfirmedHttpURL(undefined);
    }
    setError("");
    setDraft(next);
  }

  /** 切换密钥接收方时清空凭据和旧模型，避免把上一家渠道的设置带过去。 */
  function choose(id: string) {
    setPreset(id);
    setModels([]);
    changeDraft(presetDraft(id), true);
  }

  /** 探测不依赖未完成的手动行。更新列表前保持原草稿，保存时统一校验。 */
  async function submit(action: HttpConfirmation["action"], trigger: HTMLButtonElement, approval = confirmedHttpURL) {
    if (busy) return;
    setError("");
    if (!current && channels.some((channel) => channel.id === draft.id))
      return setError("提供商 ID 已存在，请更换 ID 或返回列表编辑");
    if (!draft.id) return setError("请填写提供商 ID");
    if (endpoint.href === undefined) return setError(endpoint.error);
    if (!current && !secret.trim()) return setError("请输入 API Key");
    const rows = action === "save" ? models : [];
    const ids = rows.map((item) => item.id);
    if (action === "save" && !ids.length) return setError("请先获取可用模型并勾选，或手动添加至少一个模型");
    if (ids.includes("")) return setError("请填写第 " + (ids.indexOf("") + 1) + " 个模型的 ID");
    if (new Set(ids).size !== ids.length) return setError("模型 ID 不能重复，请修改或移除重复的模型");
    if (!current && endpoint.requiresConfirmation && approval !== endpoint.href) {
      setPending({ action, trigger, baseURL: endpoint.href });
      return;
    }
    const input = {
      ...draft,
      name: draft.name.trim() || draft.id,
      models: ids,
      options: rows,
      apiKey: secret || undefined,
      confirmedHttpURL: approval,
    };
    setBusy(action);
    try {
      if (action === "discover") {
        setOffline(false);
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

  /** 仅授权弹窗展示的地址。提交时重新核对，避免复用旧地址的确认。 */
  function confirmHttp() {
    if (!pending) return;
    setConfirmedHttpURL(pending.baseURL);
    void submit(pending.action, pending.trigger, pending.baseURL);
  }

  function showTemplate(ids: string[]) {
    setError("");
    setOffline(true);
    setCatalog(ids);
  }

  function closeCatalog(rows?: ApiModel[]) {
    if (rows) setModels(rows);
    setCatalog(undefined);
  }

  return {
    draft, changeDraft, preset, choose, secret, setSecret, models, setModels,
    catalog, offline, showTemplate, closeCatalog, busy, error, submit,
    insecure: endpoint.requiresConfirmation, pending, confirmHttp, cancelHttp: () => setPending(undefined),
  };
}
