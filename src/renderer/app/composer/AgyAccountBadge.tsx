import { cn } from "@/components/lib/utils.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import type { AgyAccountInfo, ChatRunState } from "@hcode/shared/types";
import { TriangleAlert, UserRound } from "lucide-react";
import { useEffect, useState } from "react";
import { hcode } from "../bridge";

/** 邮箱较长，工具条只显示 @ 前的部分，完整地址放在提示里。 */
function shortAccount(email: string): string {
  return email.split("@")[0] || email;
}

function sameAccount(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

/**
 * agy 会话的账号标签：显示会话归属账号（新会话显示当前登录账号）；与当前 agy 登录账号不一致时标黄并说明。
 * 账号可能在 HCode 外被切换（外部切号工具改写 Token 文件），因此在切换会话、回合结束和窗口重新聚焦时重新读取。
 * 发送时主进程会再次校验，这里只负责展示，不作为拦截依据。
 */
export function AgyAccountBadge({ sessionId, runState }: { sessionId?: string; runState: ChatRunState }) {
  const [info, setInfo] = useState<AgyAccountInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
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
  }, [sessionId, runState]);

  if (error) {
    return (
      <ControlHintTooltip title="读取 agy 账号失败" description={error}>
        <span className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-ui-sm text-warning">
          <TriangleAlert className="size-3.5 shrink-0" aria-hidden />
          账号未知
        </span>
      </ControlHintTooltip>
    );
  }
  const account = info?.owner ?? info?.login;
  if (!info || !account) return null;

  const mismatch = Boolean(info.owner && info.login && !sameAccount(info.owner, info.login));
  const title = info.owner ? `本会话账号：${info.owner}` : `新会话将使用：${account}`;
  const description = mismatch
    ? `当前 agy 登录的是 ${info.login}，与本会话不一致。发送前请先在「Antigravity」把 CLI 切换到 ${info.owner}。`
    : `当前 agy 登录：${info.login ?? "未读取到"}`;

  return (
    <ControlHintTooltip title={title} description={description}>
      <span
        aria-label={mismatch ? `agy 账号不一致：会话 ${info.owner}，当前登录 ${info.login}` : `agy 账号 ${account}`}
        className={cn(
          "inline-flex h-6 max-w-72 min-w-0 items-center gap-1 rounded-md px-1.5 text-ui-sm",
          mismatch ? "bg-warning/10 text-warning" : "text-foreground-subtle",
        )}
      >
        {mismatch ? <TriangleAlert className="size-3.5 shrink-0" aria-hidden /> : <UserRound className="size-3.5 shrink-0" aria-hidden />}
        <span className="truncate">{shortAccount(account)}</span>
        {mismatch && info.login ? <span className="truncate">≠ 当前 {shortAccount(info.login)}</span> : null}
      </span>
    </ControlHintTooltip>
  );
}
