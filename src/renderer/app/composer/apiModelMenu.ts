// 自定义 API 只在新对话展示全部提供商。历史会话依据原始提供商 ID 限制可选范围。
import type { ModelOption } from "@hcode/shared/types";
import type { ModelSelectGroupItem } from "@/ModelConfigSelect.js";

export function apiMenuItems(models: readonly ModelOption[], boundModel?: string): ModelSelectGroupItem[] {
  const owner = boundModel?.split("/", 1)[0];
  // 仅在名称相同时追加 ID，避免长套餐标识挤占常用名称。
  const owners = new Map<string, string>();
  const duplicateNames = new Set<string>();
  for (const { value, providerName } of models) {
    const provider = value.split("/", 1)[0]!;
    const name = providerName || provider;
    if (owners.has(name) && owners.get(name) !== provider) duplicateNames.add(name);
    owners.set(name, provider);
  }
  return models.flatMap(({ value, label, providerName, modelName }) => {
    const split = value.indexOf("/");
    const provider = value.slice(0, split);
    if (split < 1 || (boundModel !== undefined && provider !== owner)) return [];
    const id = value.slice(split + 1);
    const name = modelName ?? label;
    const title = providerName || provider;
    return [
      {
        value,
        key: value,
        providerId: provider,
        section: duplicateNames.has(title) && title !== provider ? title + " · " + provider : title,
        name,
        detail: name !== id ? id : undefined,
      },
    ];
  });
}

/** 按钮把宽度留给模型。提示沿用菜单中的渠道标识，同名提供商也能区分。 */
export function apiModelTrigger(item: ModelSelectGroupItem | undefined) {
  if (!item) return { label: "请选择模型", tooltip: "选择模型" };
  const model = item.detail ? `${item.name}（${item.detail}）` : item.name;
  return { label: item.name, tooltip: `${model}\n渠道 · ${item.section}` };
}
