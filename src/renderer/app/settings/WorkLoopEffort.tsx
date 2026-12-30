// 根据当前模型的目录展示推理强度。选择归桌面端所有，启用后只回显宿主确认的值。
import { useId, type ReactNode } from "react";
import { thoughtLevelLabelId } from "@/chat-input-toolbar/thoughtLevelOptions.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { WorkLoopCodingSource } from "@hcode/shared/inference";
import { apiField } from "./apiModelDraft";
import { useWorkLoopEffort, type WorkLoopTask } from "./useWorkLoopModel";

// 空字符串表示跟随默认，空白值不会与合法档位冲突。
const MISSING_EFFORT = " ";

/** 与普通会话共用本地化词条，同时保留提供商标识，便于核对自定义档位。 */
function useEffortLabel(source: WorkLoopCodingSource) {
  const { intl } = useZCodeIntl();
  return (effort?: string) => {
    if (!effort) return source === "api" ? "服务默认" : "CLI 默认";
    const id = thoughtLevelLabelId(effort);
    if (typeof id !== "string") return effort;
    const label = intl.formatMessage({ id });
    return label.toLowerCase() === effort.toLowerCase() ? label : label + " (" + effort + ")";
  };
}

export function WorkLoopEffortSummary({ source, effort }: { source: WorkLoopCodingSource; effort?: string }) {
  const label = useEffortLabel(source);
  return <p>推理强度 · {label(effort)}</p>;
}

interface EffortProps {
  task: WorkLoopTask;
  source: WorkLoopCodingSource;
  model: string;
  efforts?: string[];
  disabled: boolean;
  action: ReactNode;
  actions: (selection: string, effort?: string) => ReactNode;
}

/** 模型切换时由父组件按完整模型 ID 重挂载。旧档位消失时，须明确选新档或跟随默认才可启用。 */
export function WorkLoopEffort({ task, source, model, efforts, disabled, action, actions }: EffortProps) {
  const choice = useWorkLoopEffort(task, source, model, efforts ?? []);
  const label = useEffortLabel(source);
  const warningId = useId();
  const fixed = choice.options.length === 0 && !choice.missing;
  const unavailable = disabled || !model;
  const warning = unavailable ? "" : choice.warning;
  const selection = unavailable || choice.missing ? "" : model;
  return (
    <>
      <div className="min-w-0 flex-[1_1_14rem] space-y-1">
        <div className="flex items-end gap-2">
          <label className="min-w-0 flex-1 space-y-1">
            <span>推理强度</span>
            <select className={apiField} aria-label={task === "analysis" ? "轻量分析推理强度" : "编码推理强度"}
              value={choice.missing ? MISSING_EFFORT : choice.value} disabled={unavailable || fixed}
              aria-describedby={warning ? warningId : undefined} onChange={event => choice.select(event.target.value)}>
              {choice.missing && <option disabled value={MISSING_EFFORT}>请重新选择</option>}
              <option value="">{model ? label() : "请先选择模型"}</option>
              {choice.options.map(value => <option key={value} value={value}>{label(value)}</option>)}
            </select>
          </label>
          {action}
        </div>
        {warning && <p id={warningId} role="alert" className="text-destructive">{warning}</p>}
      </div>
      {actions(selection, choice.value || undefined)}
    </>
  );
}
