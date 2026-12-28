// 提供商编辑器的草稿转换。按原始 ID 保留用户配置，只有确认选择才改写模型列表。
import snapshot from "./apiPresets.generated.json";
import { modelConfig, type ApiChannel, type ApiModel } from "@hcode/shared/apiChannels";

export const apiField =
  "min-w-0 w-full rounded-lg border border-input-border bg-input px-2.5 py-2 text-ui-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-65";
// 目录仅作显式选择的候选，不能将上千个离线模型写入用户的渠道。
export const presets = snapshot.templates as Pick<ApiChannel, "id" | "name" | "protocol" | "baseURL" | "models">[];
export function presetDraft(id: string): ApiChannel {
  const preset = presets.find((item) => item.id === id);
  return { id: "", name: "", baseURL: "", protocol: "chat", ...preset, models: [], efforts: [] };
}

/** 仅在端点与协议匹配时展示，兼顾自定义渠道 ID 及多个套餐共用同一地址的情况。 */
export function offlineModels(draft: ApiChannel, selected: string) {
  const matches = presets.filter((item) => item.protocol === draft.protocol && item.baseURL === draft.baseURL);
  const preset = matches.find((item) => item.id === (selected || draft.id));
  if (preset) return preset.models;
  if (matches.length === 1) return matches[0]!.models;
  return undefined;
}

export function editableModels(channel: ApiChannel): ApiModel[] {
  return channel.models.map((id) => {
    const option = modelConfig(channel, id);
    return { ...option, name: option.name === id ? undefined : option.name };
  });
}

/** 只移除目录中明确取消的模型。保留手填行及旧参数，新勾选的按目录顺序追加。 */
export function applySelection(current: ApiModel[], catalog: string[], chosen: ReadonlySet<string>) {
  const available = new Set(catalog);
  const rows = current.filter((row) => row.id && (!available.has(row.id) || chosen.has(row.id)));
  const kept = new Set(rows.map((row) => row.id));
  for (const id of available) if (chosen.has(id) && !kept.has(id)) rows.push({ id });
  return rows;
}
