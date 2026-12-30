// 两类任务共用来源和模型选择器。只挂载当前来源的目录，并将可启用的模型标识交给各自授权表单。
import { Fragment, useEffect, useId, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button.js";
import type { ApiChannel } from "@hcode/shared/apiChannels";
import {
  WORKLOOP_CLI_SOURCES, isCliAnalysisModel, isWorkLoopModel, workLoopEfforts, type WorkLoopCodingSource, type WorkLoopCli,
} from "@hcode/shared/inference";
import { hcode } from "../bridge";
import { useAppStore } from "../store/appStore";
import { useWorkLoopModel, useWorkLoopSource, type WorkLoopTask } from "./useWorkLoopModel";
import { ApiModelOptions, apiModelSelection, hasApiModel } from "./ApiModelOptions";
import { WorkLoopEffort } from "./WorkLoopEffort";
import { apiField } from "./apiModelDraft";
import { grantAction } from "./LocalGrant";

/** 来源控件保留焦点。切换后重建对应表单，不把上个工具的模型或修复勾选带入新工具。 */
export function WorkLoopModelPicker<Source extends WorkLoopCodingSource>({ task, sources, pending, children }: {
  task: WorkLoopTask;
  sources: Record<Source, string>;
  pending: boolean;
  children: (source: Source, selection: string, effort?: string) => ReactNode;
}) {
  const choice = useWorkLoopSource(task, sources);
  const warningId = useId();
  const source = choice.value;
  const label = task === "analysis" ? "轻量分析模型" : "编码模型";
  const actions = (selection: string, effort?: string) => source && children(source, selection, effort);
  return (
    <div className="flex flex-wrap items-start gap-3">
      <div className="min-w-0 flex-[1_1_8.5rem] space-y-1">
        <label className="block space-y-1">
          <span>{task === "analysis" ? "分析来源" : "编码来源"}</span>
          <select className={apiField} value={source} disabled={pending}
            aria-describedby={choice.warning ? warningId : undefined} onChange={event => choice.select(event.target.value)}>
            {!source && <option disabled value="">请选择来源</option>}
            {Object.entries<string>(sources).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            {task === "analysis" && <option disabled value="agy">{WORKLOOP_CLI_SOURCES.agy}（不支持轻量分析）</option>}
          </select>
        </label>
        {choice.warning && <p id={warningId} role="alert" className="text-destructive">{choice.warning}</p>}
      </div>
      {source && (
        <Fragment key={source}>
          {source === "api"
            ? <ApiModelField task={task} label={label} pending={pending} actions={actions} />
            : <CliModelField task={task} label={label} pending={pending} actions={actions} kind={source} />}
        </Fragment>
      )}
    </div>
  );
}

interface ModelProps {
  task: WorkLoopTask;
  label: string;
  pending: boolean;
  actions: (selection: string, effort?: string) => ReactNode;
}

/** 加载或刷新异常时禁止沿用旧目录启用，保留重试入口和可读提示。 */
function ModelField({ task, source, label, actions, choice, efforts, disabled, placeholder, warning, action, children }:
    Omit<ModelProps, "pending"> & {
  source: WorkLoopCodingSource;
  efforts?: string[];
  choice: ReturnType<typeof useWorkLoopModel>;
  disabled: boolean;
  placeholder: string;
  warning: string;
  action: ReactNode;
  children: ReactNode;
}) {
  const warningId = useId();
  return (
    <>
      <div className="min-w-0 flex-[2_1_11rem] space-y-1">
        <label className="block space-y-1">
          <span>{label}</span>
          <select className={apiField} value={choice.value} disabled={disabled}
            aria-describedby={warning ? warningId : undefined} onChange={event => choice.select(event.target.value)}>
            <option value="">{placeholder}</option>
            {children}
          </select>
        </label>
        {warning && <p id={warningId} role="alert" className="text-destructive">{warning}</p>}
      </div>
      <WorkLoopEffort key={choice.value} task={task} source={source} model={choice.value} efforts={efforts}
        disabled={disabled} action={action} actions={actions} />
    </>
  );
}

/** 复用模型目录返回的标识，包括 agy 聚合后的基础模型。展示名和思考强度不参与拼接。 */
function CliModelField({ task, kind, label, pending, actions }: ModelProps & { kind: WorkLoopCli }) {
  const loadModels = useAppStore(state => state.loadModels);
  const catalog = useAppStore(state => state.models[kind]);
  const loading = useAppStore(state => state.modelsLoading[kind]);
  const error = useAppStore(state => state.modelErrors[kind]);
  const supported = task === "coding" ? isWorkLoopModel : isCliAnalysisModel;
  const options = catalog?.filter(option => supported(kind, option.value)) ?? [];
  const choice = useWorkLoopModel(task, kind, value => options.some(option => option.value === value));
  useEffect(() => { void loadModels(kind); }, [kind, loadModels]);
  const unavailable = Boolean(error) || options.length === 0;
  const busy = Boolean(loading || (!catalog && !error));
  const name = WORKLOOP_CLI_SOURCES[kind];
  const warning = unavailable ? "未能获取可用模型，请检查 " + name + " 安装和登录状态。" : choice.warning;
  const refresh = (
    <Button type="button" size="sm" variant="outline" className={grantAction} disabled={pending || busy}
      aria-label={"刷新" + label + "列表"} onClick={() => void loadModels(kind, true)}>刷新模型</Button>
  );
  return (
    <ModelField task={task} source={kind} label={label} actions={actions} choice={choice} disabled={pending || busy || unavailable}
      efforts={workLoopEfforts(options.find(option => option.value === choice.value))}
      placeholder={busy ? "正在读取模型…" : "请选择模型"} warning={busy ? "" : warning} action={refresh}>
      {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </ModelField>
  );
}

/** 选择自定义 API 后才读取脱敏渠道目录。卸载后忽略旧结果，读取失败和空目录保留不同操作。 */
function ApiModelField({ task, label, pending, actions }: ModelProps) {
  const [channels, setChannels] = useState<ApiChannel[]>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const choice = useWorkLoopModel(task, "api", value => hasApiModel(channels ?? [], value));
  useEffect(() => {
    let current = true;
    async function loadChannels() {
      setFailed(false);
      try {
        const list = await hcode.invoke("channels:list");
        if (current) setChannels(list);
      } catch {
        if (current) setFailed(true);
      }
    }
    void loadChannels();
    return () => { current = false; };
  }, [attempt]);
  const hasModels = channels?.some(channel => channel.models.length);
  const empty = failed ? "读取失败" : "正在读取渠道…";
  const placeholder = hasModels ? "选择渠道与模型" : "请先添加模型提供商";
  const warning = failed ? "无法读取渠道。" : "";
  const manage = failed
    ? <Button type="button" size="sm" variant="outline" className={grantAction} disabled={pending}
        onClick={() => setAttempt(attempt + 1)}>重新读取渠道</Button>
    : <Button type="button" size="sm" variant="outline" className={grantAction} disabled={pending}
        onClick={() => useAppStore.getState().setSettingsOpen(true, "api")}>管理模型提供商</Button>;
  return (
    <ModelField task={task} source="api" label={label} actions={actions} choice={choice} disabled={pending || !hasModels}
      efforts={apiModelSelection(channels ?? [], choice.value)?.efforts}
      placeholder={channels ? placeholder : empty} warning={channels ? choice.warning : warning} action={manage}>
      <ApiModelOptions channels={channels ?? []} />
    </ModelField>
  );
}
