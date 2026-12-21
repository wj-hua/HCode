import { cn } from "@/components/lib/utils.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import type { AgyAccountInfo, ChatRunState } from "@hcode/shared/types";
import { TriangleAlert, UserRound } from "lucide-react";
import { useEffect, useState } from "react";
import { hcode } from "../bridge";

/** 输入框读取到的 agy 账号状态；mismatch 表示会话归属账号与当前登录账号不同，此时不应发送。 */
export interface AgyAccountState {
  info: AgyAccountInfo | null;
  error: string | null;
  mismatch: boolean;
}

/** 邮箱较长，工具条只显示 @ 前的部分，完整地址放在提示里。 */
function shortAccount(email: string): string {
  return email.split("@")[0] || email;
}

function sameAccount(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

/**
 * 读取 agy 会话归属账号与当前登录账号；enabled 为 false（非 agy 会话）时不读取。
 * 账号可能在 HCode 外被切换（外部切号工具改写 Token 文件），因此在切换会话、回合结束和窗口重新聚焦时重新读取。
 * 这里的 mismatch 只用于界面提示和提前拦截，发送时主进程仍会再次校验。
 */
export function useAgyAccount(enabled: boolean, sessionId: string | undefined, runState: ChatRunState): AgyAccountState {
  const [info, setInfo] = useState<AgyAccountInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setInfo(null);
    setError(null);
    if (!enabled) return;
    let cancelled = false;
    const load = () => {
      hcode.invoke("agy:account", sessionId).then(
        (next) => { if (!cancelled) { setInfo(next); setError(null); } },
        (reason: unknown) => { if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason)); },
      );
    };
    load();
    window.addEventListener("focus", load);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", load);
    };
  }, [enabled, sessionId, runState]);

  const mismatch = Boolean(info?.owner && info.login && !sameAccount(info.owner, info.login));
  return { info, error, mismatch };
}

/** 判断当前状态是否会渲染账号标签，避免窄屏次级条在加载态出现空行。 */
export function hasAgyAccountBadge(state: AgyAccountState): boolean {
  return Boolean(state.error || (state.info && (state.info.owner ?? state.info.login)));
}

/**
 * 工具条里的账号标签：显示会话归属账号（新会话显示当前登录账号）。
 * 账号不一致时只显示简短的「账号不一致」——工具条与模型选择同处一行，写全两个账号会把整组控件挤到下一行；
 * 完整说明由输入框上方的 AgyAccountNotice 展示。
 */
export function AgyAccountBadge({ state, className }: { state: AgyAccountState; className?: string }) {
  const { info, error, mismatch } = state;
  if (error) {
    return (
      <ControlHintTooltip title="读取 agy 账号失败" description={error}>
        <span className={cn("inline-flex h-6 min-w-0 items-center gap-1 rounded-md px-1.5 text-ui-sm text-warning", className)}>
          <TriangleAlert className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate">账号未知</span>
        </span>
      </ControlHintTooltip>
    );
  }
  const account = info?.owner ?? info?.login;
  if (!info || !account) return null;

  const title = mismatch ? "agy 账号不一致" : info.owner ? `本会话账号：${info.owner}` : `新会话将使用：${account}`;
  const description = mismatch
    ? `本会话属于 ${info.owner}，当前 agy 登录的是 ${info.login}。`
    : `当前 agy 登录：${info.login ?? "未读取到"}`;

  return (
    <ControlHintTooltip title={title} description={description}>
      <span
        aria-label={mismatch ? `agy 账号不一致：会话 ${info.owner}，当前登录 ${info.login}` : `agy 账号 ${account}`}
        className={cn(
          "inline-flex h-6 max-w-40 min-w-0 items-center gap-1 rounded-md px-1.5 text-ui-sm",
          mismatch ? "bg-warning/10 text-warning" : "text-foreground-subtle",
          className,
        )}
      >
        {mismatch ? <TriangleAlert className="size-3.5 shrink-0" aria-hidden /> : <UserRound className="size-3.5 shrink-0" aria-hidden />}
        <span className="truncate">{mismatch ? "账号不一致" : shortAccount(account)}</span>
      </span>
    </ControlHintTooltip>
  );
}

/** 输入框上方的常驻提示：账号不一致期间一直显示，用户在发送前就能看到，而不是点了发送才在顶部弹出。 */
export function AgyAccountNotice({ state }: { state: AgyAccountState }) {
  const { info, mismatch } = state;
  if (!mismatch || !info?.owner || !info.login) return null;
  return (
    <div role="alert" className="mb-2 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/8 px-3 py-2 text-ui-sm text-foreground-subtle">
      <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden />
      <span>该 agy 会话属于 {info.owner}，当前 agy 登录的是 {info.login}。请先在「Antigravity」把 CLI 切换到 {info.owner} 再发送。</span>
    </div>
  );
}
