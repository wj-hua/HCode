// 单个提供商的手动模型目录。原始模型 ID 用于发送，名称与容量可独立配置。
import { useState } from "react";
import { ChevronDown, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import type { ApiModel } from "@hcode/shared/apiChannels";
import { apiField } from "./apiModelDraft";

interface Props {
  models: ApiModel[];
  onChange: (rows: ApiModel[]) => void;
}

export function ApiModelRows({ models, onChange }: Props) {
  const [expanded, setExpanded] = useState<number>();
  function patch(index: number, update: Partial<ApiModel>) {
    onChange(models.map((item, position) => (position === index ? { ...item, ...update } : item)));
  }
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <span className="font-medium">模型列表 · {models.length}</span>
        <Button size="sm" variant="ghost" onClick={() => onChange([...models, { id: "" }])}>
          <Plus className="size-3.5" />
          手动添加
        </Button>
      </div>
      {!models.length && (
        <p className="rounded-lg border border-dashed border-border py-4 text-center text-foreground-subtle">
          获取可用模型，或手动添加模型 ID
        </p>
      )}
      {models.map((row, index) => (
        <div key={index} className="space-y-2">
          <div className="flex items-center gap-1.5">
            <input
              className={apiField + " flex-1 font-mono"}
              aria-label={"模型 ID " + (index + 1)}
              placeholder="模型 ID"
              value={row.id}
              onChange={(event) => patch(index, { id: event.target.value.trim() })}
            />
            <input
              className={apiField + " flex-1"}
              aria-label={"显示名称 " + (index + 1)}
              placeholder="显示名称（可选）"
              value={row.name ?? ""}
              onChange={(event) => patch(index, { name: event.target.value || undefined })}
            />
            <Button
              variant="ghost"
              size="sm"
              aria-expanded={expanded === index}
              aria-label={"模型选项 " + (index + 1)}
              onClick={() => setExpanded(expanded === index ? undefined : index)}
            >
              选项
              <ChevronDown className={expanded === index ? "size-3.5 rotate-180" : "size-3.5"} />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              aria-label={"移除模型 " + (row.id || index + 1)}
              onClick={() => {
                setExpanded(undefined);
                onChange(models.filter((_, position) => position !== index));
              }}
            >
              <Trash2 className="size-3.5" />
            </Button>
          </div>
          {expanded === index && <ModelFields row={row} update={(value) => patch(index, value)} />}
        </div>
      ))}
    </div>
  );
}

function ModelFields({ row, update }: { row: ApiModel; update: (value: Partial<ApiModel>) => void }) {
  const [levels, setLevels] = useState(row.efforts?.join(", ") ?? "");
  return (
    <div className="grid grid-cols-2 gap-3 rounded-lg bg-surface p-3">
      <label className="space-y-1">
        <span>上下文窗口</span>
        <input
          className={apiField}
          type="number"
          min="1"
          placeholder="Tokens"
          value={row.contextWindow ?? ""}
          onChange={(event) => update({ contextWindow: event.target.value ? Number(event.target.value) : undefined })}
        />
      </label>
      <label className="space-y-1">
        <span>最大输出</span>
        <input
          className={apiField}
          type="number"
          min="1"
          placeholder="Tokens"
          value={row.maxOutputTokens ?? ""}
          onChange={(event) => update({ maxOutputTokens: event.target.value ? Number(event.target.value) : undefined })}
        />
      </label>
      <label className="col-span-2 space-y-1">
        <span>思考强度（按从低到高填写，留空不指定）</span>
        <input
          className={apiField}
          placeholder="low, medium, high"
          value={levels}
          onChange={(event) => {
            setLevels(event.target.value);
            update({ efforts: [...new Set(event.target.value.split(/[\s,，]+/).filter(Boolean))] });
          }}
        />
      </label>
    </div>
  );
}
