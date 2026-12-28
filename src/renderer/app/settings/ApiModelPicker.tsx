// 仅编辑本次发现结果的选择集。搜索、取消和全选不会改变已保存的提供商配置。
import { useState } from "react";
import { Button } from "@/components/ui/button.js";
import type { ApiModel } from "@hcode/shared/apiChannels";
import { apiField, applySelection } from "./apiModelDraft";

interface Props {
  catalog: string[];
  offline: boolean;
  models: ApiModel[];
  onClose: (rows?: ApiModel[]) => void;
}
export function ApiModelPicker({ catalog, models, onClose, offline }: Props) {
  const [search, setSearch] = useState("");
  const [chosen, setChosen] = useState(() => new Set(models.map((item) => item.id).filter((id) => catalog.includes(id))));
  const matches = catalog.filter((id) => id.toLowerCase().includes(search.trim().toLowerCase()));
  const result = applySelection(models, catalog, chosen);
  function check(ids: string[], value: boolean) {
    const next = new Set(chosen);
    for (const id of ids)
      if (value) next.add(id);
      else next.delete(id);
    setChosen(next);
  }
  return (
    <div className="space-y-2 rounded-xl border border-border bg-surface/50 p-3">
      <div className="flex items-center justify-between gap-2">
        <strong>{offline ? "模板模型" : "可用模型"}</strong>
        <span role="status" className="text-ui-xs text-foreground-subtle">
          已选 {chosen.size} / {catalog.length}
        </span>
      </div>
      {offline && <p className="text-ui-xs text-foreground-subtle">离线目录无需密钥。账号可用范围以提供商为准。</p>}
      <input
        type="search"
        autoFocus
        aria-label="搜索可用模型"
        className={apiField}
        placeholder="搜索模型 ID"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      <div className="flex items-center gap-1">
        <span className="mr-auto text-ui-xs text-foreground-subtle">匹配 {matches.length} 个</span>
        <Button size="sm" variant="ghost" disabled={!matches.length} onClick={() => check(matches, true)}>
          全选匹配项
        </Button>
        <Button size="sm" variant="ghost" disabled={!matches.length} onClick={() => check(matches, false)}>
          取消全选
        </Button>
      </div>
      <div className="max-h-44 overflow-auto overscroll-contain">
        {!matches.length && <p className="py-3 text-center text-foreground-subtle">没有匹配的模型</p>}
        {matches.map((id) => (
          <label key={id} className="flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-2 hover:bg-menu-hover">
            <input type="checkbox" checked={chosen.has(id)} onChange={(event) => check([id], event.target.checked)} />
            <span className="truncate font-mono text-ui-xs" title={id}>
              {id}
            </span>
          </label>
        ))}
      </div>
      <div className="flex items-center justify-end gap-2">
        <Button size="sm" variant="outline" onClick={() => onClose()}>
          取消选择
        </Button>
        <Button size="sm" disabled={!result.length} onClick={() => onClose(result)}>
          更新列表
        </Button>
      </div>
    </div>
  );
}
