// 读取已结束子会话的原生记录，保留同一次读取返回的消息、模型与会话统计。
import { useEffect, useState } from "react";
import type { AgentKind, SessionLoadResult } from "@hcode/shared/types";
import { hcode } from "../bridge";

/** 没有可读取的原生 ID 时不发起请求。切换记录后忽略上一条记录的迟到结果及错误。 */
export function useChildHistory(agent: AgentKind, projectPath: string, id?: string) {
  const [history, setHistory] = useState<SessionLoadResult>();
  const [error, setError] = useState("");
  useEffect(() => {
    setHistory(undefined);
    setError("");
    if (!id) return;
    let current = true;
    async function load(nativeId: string) {
      try {
        const result = await hcode.invoke("sessions:load", { agent, id: nativeId, projectPath }, { complete: true });
        if (current) setHistory(result);
      } catch (reason) {
        if (current) setError(String(reason));
      }
    }
    void load(id);
    return () => { current = false; };
  }, [agent, projectPath, id]);
  return { history, error };
}
