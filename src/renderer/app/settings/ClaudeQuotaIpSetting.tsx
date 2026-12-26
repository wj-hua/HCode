// 只编辑 Claude 额度自动刷新条件，读取当前出口仅填入草稿，用户保存后才生效。
import { useState } from "react";
import { Button } from "@/components/ui/button.js";
import { hcode } from "../bridge";
import { errorMessage, useAppStore } from "../store/appStore";

export function ClaudeQuotaIpSetting() {
  const saved = useAppStore(state => state.settings.claudeQuotaIp);
  const updateSettings = useAppStore(state => state.updateSettings);
  const [draft, setDraft] = useState(saved);
  const [busy, setBusy] = useState<"detect" | "save" | null>(null);
  const [error, setError] = useState("");
  const changed = draft.trim() !== saved;

  /** 读取失败时保留输入，保存失败时继续使用上次的设置。 */
  async function apply(action: "detect" | "save") {
    setBusy(action);
    setError("");
    try {
      if (action === "detect") {
        setDraft(await hcode.invoke("quota:detectIp"));
        return;
      }
      await updateSettings({ claudeQuotaIp: draft.trim() });
      setDraft(useAppStore.getState().settings.claudeQuotaIp);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor="claude-quota-ip" className="text-ui-sm font-medium">额度自动刷新 · 出口 IP</label>
        <span role="status" className="text-ui-xs text-foreground-subtle">
          {changed ? "尚未保存" : saved ? "已限制" : "不限制"}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input
          id="claude-quota-ip"
          aria-describedby="claude-quota-help"
          placeholder="IPv4 或 IPv6，留空不限制"
          value={draft}
          disabled={busy !== null}
          spellCheck={false}
          onChange={event => { setDraft(event.target.value); setError(""); }}
          className="h-8 min-w-0 flex-[1_1_13rem] rounded-lg border border-input-border bg-input px-2.5 font-mono text-ui-xs outline-none focus:border-input-border-focused"
        />
        <Button type="button" variant="ghost" size="sm" disabled={!!busy} onClick={() => void apply("detect")}>
          {busy === "detect" ? "检测中…" : "填入当前 IP"}
        </Button>
        <Button type="button" variant="outline" size="sm" disabled={!!busy || !changed} onClick={() => void apply("save")}>
          {busy === "save" ? "保存中…" : "保存"}
        </Button>
      </div>
      <p id="claude-quota-help" className="text-ui-xs leading-relaxed text-foreground-subtle">
        仅当 IPLeak 检测到的出口 IP 匹配时自动刷新 Claude 额度。手动刷新和聊天不受影响。
      </p>
      {error && <p role="alert" className="text-ui-xs text-destructive">{error}</p>}
    </div>
  );
}
