// 桌面提供商目录。密钥只由编辑器写入，列表和对话端仅接收已脱敏的配置。
import { useState, useEffect } from "react";
import { Check, ChevronRight, Plus, Server } from "lucide-react";
import { API_PROTOCOLS, modelConfig, type ApiChannel } from "@hcode/shared/apiChannels";
import { getDefaultModel } from "@hcode/shared/types";
import { Button } from "@/components/ui/button.js";
import { hcode, isRemote } from "../bridge";
import { errorMessage, useAppStore } from "../store/appStore";
import { ApiProviderEditor } from "./ApiProviderEditor";
import { apiField } from "./apiModelDraft";

export function ApiChannels() {
  const [channels, setChannels] = useState<ApiChannel[]>();
  const [editing, setEditing] = useState<ApiChannel | "add">();
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [revision, reload] = useState(0);
  useEffect(() => {
    if (isRemote) return;
    let active = true;
    async function load() {
      try {
        const items = await hcode.invoke("channels:list");
        if (active) setChannels(items);
      } catch (reason) {
        if (active) setError(errorMessage(reason));
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [revision]);
  if (isRemote) return <p>请在桌面端管理提供商和密钥。</p>;
  if (!channels)
    return error ? (
      <div role="alert">
        {error}{" "}
        <Button
          variant="outline"
          onClick={() => {
            setError("");
            reload((value) => value + 1);
          }}
        >
          重试
        </Button>
      </div>
    ) : (
      <p role="status">正在读取提供商…</p>
    );

  /** 保存成功即更新目录。刷新失败需单独说明，避免引导用户再次提交密钥。 */
  async function saved(items: ApiChannel[]) {
    setEditing(undefined);
    setChannels(items);
    setMessage("已保存，新对话中可选择这些模型。");
    setError("");
    const store = useAppStore.getState();
    try {
      await Promise.all([store.refreshAgentStatuses(), store.loadModels("api", true)]);
      const failure = useAppStore.getState().modelErrors.api;
      if (failure) setError(failure);
    } catch (reason) {
      setError("刷新对话菜单失败，" + errorMessage(reason));
    }
  }
  function edit(item?: ApiChannel) {
    setEditing(item ?? "add");
    setError("");
    setMessage("");
  }
  if (editing)
    return (
      <ApiProviderEditor
        current={editing === "add" ? undefined : editing}
        channels={channels}
        onCancel={() => setEditing(undefined)}
        onSaved={saved}
      />
    );
  return (
    <section className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold">模型提供商</h3>
        <Button onClick={() => edit()}>
          <Plus />
          添加模型提供商
        </Button>
      </div>
      <p className="text-ui-sm text-foreground-subtle">
        在新对话中，点击输入框右下角的模型名，选择「自定义 API」，再按提供商选择模型。
      </p>
      {message && (
        <p role="status" className="text-ui-sm text-emerald-600 dark:text-emerald-400">
          {message}
        </p>
      )}
      {error && (
        <p role="alert" className="break-words text-ui-sm text-destructive">
          {error}
        </p>
      )}
      {channels.length ? (
        <DefaultApiModel channels={channels} />
      ) : (
        <p className="rounded-xl border border-dashed border-border p-6 text-center text-ui-sm">
          尚未配置提供商。可使用常用服务或自定义兼容接口。
        </p>
      )}
      <ProviderList channels={channels} edit={edit} />
      <p className="text-ui-xs leading-relaxed text-foreground-subtle">
        密钥在本机加密保存。默认仅发送文字和对话历史。开启工具后，读取的文件内容和工具结果会发送给所选提供商。使用 Harness
        插件请选 DeepSeek Harness。
      </p>
    </section>
  );
}

/** 与「模型与 CLI」共用默认模型偏好，不替用户切换当前会话。 */
function DefaultApiModel({ channels }: { channels: ApiChannel[] }) {
  const settings = useAppStore((state) => state.settings);
  const update = useAppStore((state) => state.updateSettings);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const current = getDefaultModel(settings, "api");
  const hasCurrent = channels.some((item) => item.models.some((id) => item.id + "/" + id === current));
  async function select(value: string) {
    setPending(true);
    setError("");
    try {
      await update(
        value === "last"
          ? { defaultModelModes: { api: "lastSelected" } }
          : { defaultModels: { api: value }, defaultModelModes: { api: "fixed" } },
      );
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="space-y-1">
      <label className="flex items-center justify-between gap-4 text-ui-sm font-medium">
        新建 API 对话的默认模型
        <select
          className={apiField + " max-w-[58%]"}
          disabled={pending}
          value={settings.defaultModelModes.api === "lastSelected" ? "last" : current}
          onChange={(event) => void select(event.target.value)}
        >
          <option value="">发送前选择模型</option>
          <option value="last">沿用上次手动选择</option>
          {!!current && !hasCurrent && (
            <option disabled value={current}>
              模型不可用，请重新选择
            </option>
          )}
          {channels.map((item) => (
            <optgroup key={item.id} label={item.name + " · " + item.id}>
              {item.models.map((id) => (
                <option key={id} value={item.id + "/" + id}>
                  {item.name} · {modelConfig(item, id).name}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

function ProviderList({ channels, edit }: { channels: ApiChannel[]; edit: (item: ApiChannel) => void }) {
  return (
    <div className="space-y-3">
      {channels.map((item) => (
        <button
          type="button"
          key={item.id}
          onClick={() => edit(item)}
          aria-label={"编辑 " + item.name}
          className="group flex w-full min-w-0 items-center gap-3 rounded-xl border border-border/70 bg-card/40 p-4 text-left shadow-2xs hover:border-border-hover focus-visible:outline-ring"
        >
          <span className="rounded-lg bg-surface p-2.5">
            <Server className="size-4" />
          </span>
          <span className="min-w-0 flex-1 space-y-1">
            <span className="flex items-center gap-2">
              <strong className="truncate text-ui-base">{item.name}</strong>
              <span className="truncate font-mono text-ui-xs text-foreground-subtle">{item.id}</span>
            </span>
            <span className="block truncate text-ui-xs text-foreground-subtle">
              {API_PROTOCOLS[item.protocol]} · {item.baseURL}
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1 text-ui-xs">
            <Check className="size-3.5 text-emerald-500" />
            {item.models.length} 个模型
          </span>
          <ChevronRight className="size-4 shrink-0 text-foreground-subtle" />
        </button>
      ))}
    </div>
  );
}
