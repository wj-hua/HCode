// 桌面端只保存 GWorkLoop 的来源与模型偏好，令牌、目录和修复权限不进入本机存储。
import { useState } from "react";
import type { WorkLoopCodingSource } from "@hcode/shared/inference";

export type WorkLoopTask = "analysis" | "coding";
const SOURCE_KEYS = {
  analysis: "hcode.gworkloop.analysisSource",
  coding: "hcode.gworkloop.codingSource",
} as const;
const MODEL_KEYS = {
  analysis: {
    api: "hcode.gworkloop.analysisModel",
    codex: "hcode.gworkloop.analysisCodex",
    claude: "hcode.gworkloop.analysisClaude",
    agy: "hcode.gworkloop.analysisAgy",
  },
  coding: {
    api: "hcode.gworkloop.codingApi",
    // 旧版编码只用 Codex，原键仍归 Codex，不向其他工具迁移。
    codex: "hcode.gworkloop.codingModel",
    claude: "hcode.gworkloop.codingClaude",
    agy: "hcode.gworkloop.codingAgy",
  },
} as const satisfies Record<WorkLoopTask, Record<WorkLoopCodingSource, string>>;

/** 每次挂载从本机读取。仅从未设置时才使用初始来源，已失效的偏好等待用户重新选择。 */
function useChoice(key: string, label: "来源" | "模型", available: (value: string) => boolean, initial = "") {
  const [choice, setChoice] = useState(() => {
    try {
      return { id: localStorage.getItem(key) ?? initial, warning: "" };
    } catch {
      return { id: "", warning: "无法读取本机" + label + "偏好，请重新选择。" };
    }
  });

  /** 只保存用户手动选择，不随模型目录的异步加载改写偏好。 */
  function select(id: string) {
    try {
      if (id) localStorage.setItem(key, id);
      else localStorage.removeItem(key);
      setChoice({ id, warning: "" });
    } catch {
      setChoice({ id, warning: "本机未能保存" + label + "选择，离开此页后请重新核对。" });
    }
  }

  const missing = choice.id !== "" && !available(choice.id);
  return {
    value: missing ? "" : choice.id,
    warning: missing ? "之前选择的" + label + "不可用，请重新选择。" : choice.warning,
    select,
  };
}

/** 各任务按当前支持的来源校验偏好，旧来源下架后等待重新选择。 */
export function useWorkLoopSource<Source extends WorkLoopCodingSource>(task: WorkLoopTask, sources: Record<Source, string>) {
  const choice = useChoice(SOURCE_KEYS[task], "来源", value => Object.hasOwn(sources, value), "codex");
  return { ...choice, value: choice.value as Source | "" };
}

/** 更换来源时由表单按来源重建，确保仅使用当前工具的历史选择。 */
export function useWorkLoopModel(task: WorkLoopTask, source: WorkLoopCodingSource, available: (value: string) => boolean) {
  return useChoice(MODEL_KEYS[task][source], "模型", available);
}
