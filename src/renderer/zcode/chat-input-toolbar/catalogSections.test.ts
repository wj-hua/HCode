// 使用实际的渠道菜单映射，验证搜索、最近选择与当前会话受限范围一致。
import { expect, it } from "vitest";
import { apiMenuItems } from "@app/composer/apiModelMenu";
import { catalogSections } from "./catalogSections";

const models = [
  { value: "one/org/pro", label: "Pro", modelName: "Pro", providerName: "千问" },
  { value: "two/org/pro", label: "Pro", modelName: "Pro", providerName: "直连" },
  { value: "one/fast", label: "Fast", providerName: "千问" },
];
const items = apiMenuItems(models);
const recent = ["gone/org/pro", "two/org/pro", "one/org/pro"];

it("按提供商汇总，最近选择保留来源，移除不可用的历史项", () => {
  const root = catalogSections(items, recent, "", "");
  expect(root.providers.map((group) => [group.label, group.models.length])).toEqual([
    ["千问", 2],
    ["直连", 1],
  ]);
  expect(root.shortcuts.map((item) => [item.value, item.badgeLabel])).toEqual([
    ["two/org/pro", "直连"],
    ["one/org/pro", "千问"],
  ]);
  expect(root.sections).toHaveLength(0);
});
it("二级列表内也可以跨供应商搜索，清空查询还原原级别", () => {
  expect(catalogSections(items, recent, "one", " ORG/PRO ").sections.map((group) => group.id)).toEqual(["one", "two"]);
  expect(catalogSections(items, recent, "one", "直连").sections.map((group) => group.id)).toEqual(["two"]);
  expect(catalogSections(items, recent, "one", "").sections.map((group) => group.id)).toEqual(["one"]);
  expect(catalogSections(items, recent, "one", "missing").sections).toHaveLength(0);
  expect(catalogSections(items, recent, "removed", "").providers).toHaveLength(2);
});
it("单渠道直达模型，已绑定的会话不能从搜索或历史切到其他渠道", () => {
  const scoped = apiMenuItems(models, "one/fast");
  const menu = catalogSections(scoped, recent, "", "");
  expect(menu.providers).toHaveLength(0);
  expect(menu.shortcuts).toHaveLength(0);
  expect(menu.sections[0]?.models.map((item) => item.value)).toEqual(["one/org/pro", "one/fast"]);
  expect(catalogSections(scoped, recent, "", "直连").sections).toHaveLength(0);
});

it("单渠道长列表把最近模型提前，同一个模型只出现一次", () => {
  const rows = apiMenuItems(
    Array.from({ length: 6 }, (_, index) => ({
      value: "one/model-" + index,
      label: "模型 " + index,
      providerName: "千问",
    })),
  );
  const menu = catalogSections(rows, ["one/model-5", "other/model-2"], "", "");
  expect(menu.shortcuts.map((item) => item.value)).toEqual(["one/model-5"]);
  expect(menu.sections[0]?.models).toEqual(rows.slice(0, 5));
  const search = catalogSections(rows, ["one/model-5"], "", "model-5");
  expect(search.shortcuts).toHaveLength(0);
  expect(search.sections[0]?.models).toEqual(rows.slice(-1));
});
