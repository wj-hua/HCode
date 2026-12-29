// Harness 安装指引只提供本机插件目录和连接检测。安装、审批和重启均由用户在 Harness 中完成。
import { useEffect, useState } from "react";
import { Check, Copy, RefreshCw } from "lucide-react";
import { HARNESS_OFFLINE } from "@hcode/shared/agents";
import type { AgentStatus } from "@hcode/shared/types";
import { Button } from "@/components/ui/button.js";
import { hcode, isRemote } from "../bridge";
import { errorMessage, useAppStore } from "../store/appStore";

function PluginAddress() {
  const [path, setPath] = useState("");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [copying, setCopying] = useState(false);

  useEffect(() => {
    let active = true;
    async function readPath() {
      try {
        const directory = await hcode.invoke("harness:pluginPath");
        if (active) setPath(directory);
      } catch (cause) {
        if (active) setError(errorMessage(cause));
      }
    }
    void readPath();
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  /** 等桌面剪贴板写入成功才显示确认。失败时保留可选中的完整路径。 */
  async function copy() {
    setCopying(true);
    setCopied(false);
    setError("");
    try {
      await hcode.invoke("app:copyText", path);
      setCopied(true);
    } catch (cause) {
      setError("复制失败，请手动选择插件地址复制。" + errorMessage(cause));
    } finally {
      setCopying(false);
    }
  }

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 flex-[1_1_15rem] select-text break-all rounded-lg border border-border/60 bg-surface px-2.5 py-1.5 font-mono text-ui-xs text-foreground">
          {path || (error ? "插件地址不可用" : "正在读取插件地址…")}
        </code>
        <Button type="button" variant="outline" size="sm" className="h-8 focus-visible:ring-2 focus-visible:ring-ring" disabled={!path || copying} onClick={copy} aria-live="polite">
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
          {copied ? "地址复制成功" : "复制插件地址"}
        </Button>
      </div>
      {error && <p role="alert" className="text-ui-xs text-destructive break-words">{error}</p>}
    </>
  );
}

export function HarnessBridgeSetting({ status }: { status?: AgentStatus }) {
  const [checking, setChecking] = useState(false);
  const [message, setMessage] = useState("");
  useEffect(() => setMessage(""), [status?.found]);
  const refresh = useAppStore((state) => state.refreshAgentStatuses);

  /** 复用全局检测结果，模型列表随连接状态和宿主 PID 更新。 */
  async function checkConnection() {
    setChecking(true);
    setMessage("");
    try {
      await refresh();
      const harness = useAppStore.getState().agentStatuses?.find((item) => item.kind === "dsh");
      if (harness?.error === HARNESS_OFFLINE) setMessage("仍未连接，请确认插件已启用并重启 Harness。");
    } catch (cause) {
      setMessage(errorMessage(cause));
    } finally {
      setChecking(false);
    }
  }

  if (isRemote) return <p className="text-ui-sm text-foreground-subtle">请在 Mac 上的 HCode 中复制桥接插件地址。</p>;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-ui-sm font-medium">Harness 桥接插件</span>
        <Button type="button" size="sm" variant="ghost" className="focus-visible:ring-2 focus-visible:ring-ring" disabled={checking} onClick={checkConnection}>
          <RefreshCw className="size-3.5" />
          {checking ? "检测中…" : "重新检测"}
        </Button>
      </div>
      <PluginAddress />
      {status?.found && !status.harnessDelegation && (
        <p role="status" className="text-ui-xs text-foreground-subtle">当前桥接仅支持接收委派。请更新到随附的桥接插件，重启 Harness 后重新检测。</p>
      )}
      {status?.found ? (
        <p className="text-ui-xs text-foreground-subtle">默认模式用于新建或重新打开的会话。可在输入框单独调整，实际权限和审批由 Harness 管理。</p>
      ) : (
        <div className="space-y-1 text-ui-xs leading-relaxed text-foreground-subtle">
          <p className="text-ui-sm text-foreground">在 Harness 的「插件 → 添加插件」中粘贴地址并安装。重启 Harness 后，点击「重新检测」。</p>
          <p>启用后，同一 Mac 账户下的其他程序也能读取会话、发送消息和停止任务。</p>
          {status?.error && status.error !== HARNESS_OFFLINE && <p role="alert" className="text-destructive">{status.error}</p>}
        </div>
      )}
      {message && <p role="status" className="text-ui-xs text-destructive">{message}</p>}
    </div>
  );
}
