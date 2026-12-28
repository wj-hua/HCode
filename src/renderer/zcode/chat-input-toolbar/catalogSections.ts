// 选模菜单的两级导航和全局搜索只处理当前会话可见的模型，不从历史记录补充模型。
import type { ModelSelectGroupItem } from "@/ModelConfigSelect.js";

export interface ProviderSection {
  id: string;
  label: string;
  models: ModelSelectGroupItem[];
}

const SHORT_LIST_LIMIT = 4;

/** 搜索临时跨越层级，清空时回到原来的提供商。单渠道长列表前置最近使用项，不重复展示。 */
export function catalogSections(
  items: readonly ModelSelectGroupItem[],
  recent: readonly string[],
  provider: string,
  query: string,
) {
  const groups = new Map<string, ProviderSection>();
  const text = query.trim().toLowerCase();
  for (const item of items) {
    const id = item.providerId;
    if (!id) continue;
    const group = groups.get(id) ?? { id, label: item.section ?? id, models: [] };
    group.models.push(item);
    groups.set(id, group);
  }
  const all = [...groups.values()];
  const multiple = all.length > 1;
  const active = multiple ? groups.get(provider) : undefined;
  const home = multiple && !active && !text;
  const longList = items.length > SHORT_LIST_LIMIT;
  const showRecent = !active && !text && (multiple || longList);
  const shortcuts = showRecent
    ? recent.flatMap((value) => {
        const item = items.find((candidate) => candidate.value === value);
        if (!item) return [];
        return multiple ? [{ ...item, badgeLabel: item.section }] : [item];
      })
    : [];
  let sections = home ? [] : all;
  if (!multiple && shortcuts.length) {
    sections = all.map((group) => ({ ...group, models: group.models.filter((item) => !shortcuts.includes(item)) }));
  }
  if (active) sections = [active];
  if (text) {
    sections = all
      .map((group) => ({
        ...group,
        models: group.models.filter((item) =>
          [item.name, item.value, group.label].some((label) => label.toLowerCase().includes(text)),
        ),
      }))
      .filter((group) => group.models.length);
  }
  return { providers: home ? all : [], sections, shortcuts, active: text ? undefined : active, longList, multiple };
}
