// GWorkLoop 两项能力共用启用、撤销与刷新状态，设置页只接收展示所需的信息。
import { useEffect, useRef, useState } from "react";
import type { LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";

export const grantAction = "h-8 focus-visible:ring-2 focus-visible:ring-ring active:opacity-75 motion-reduce:transition-none";

/** 各授权入口的本机通道。对象须为模块级常量，模型目录由各自表单按需读取。 */
export interface GrantChannels<Config, Status> {
  status(): Promise<Status | null>;
  enable(config: Config): Promise<Status>;
  revoke(): Promise<void>;
  errors: { read: string; enable: string };
}

type View<Status> = { enabled: false } | { enabled: true; status: Status };

/** 已授权时不依赖候选目录能否读取，确保撤销始终可用。旧的读取结果不能覆盖新授权。 */
export function useLocalGrant<Config, Status>(channels: GrantChannels<Config, Status>) {
  const [view, setView] = useState<View<Status>>();
  const [pending, setPending] = useState(true);
  const [error, setError] = useState("");
  const sequence = useRef(0);
  const changing = useRef(false);

  async function refresh() {
    const current = ++sequence.current;
    setPending(true);
    setError("");
    try {
      const status = await channels.status();
      if (current === sequence.current) setView(status ? { enabled: true, status } : { enabled: false });
    } catch {
      if (current === sequence.current) setError(channels.errors.read);
    } finally {
      if (current === sequence.current) setPending(false);
    }
  }

  useEffect(() => {
    void refresh();
    return () => { sequence.current++; };
  }, []);

  /** 只有明确点击启用才传入配置。撤销后重新读取状态，绝不自动续期。 */
  async function change(config?: Config) {
    // React 提交 disabled 之前的重复输入也不能重复启用。
    if (changing.current) return;
    changing.current = true;
    setPending(true);
    setError("");
    try {
      if (!config) {
        await channels.revoke();
        setView(undefined);
        await refresh();
        return;
      }
      setView({ enabled: true, status: await channels.enable(config) });
    } catch {
      setError(config ? channels.errors.enable : "未能确认撤销，重启后可能再次启用。请检查目录权限并重试。");
    } finally {
      changing.current = false;
      setPending(false);
    }
  }

  return { view, pending, error, refresh, change };
}

/** 标题、状态、错误、撤销和刷新的共用外框。 */
export function GrantSection({ title, icon: Icon, description, grant, children }: {
  title: string;
  icon: LucideIcon;
  description: string;
  grant: { view?: { enabled: boolean }; pending: boolean; error: string; refresh: () => Promise<void>; change: () => Promise<void> };
  children: React.ReactNode;
}) {
  const { view, pending, error, refresh, change } = grant;
  const activation = view?.enabled ? "已启用" : "未启用";
  const status = view && !error ? activation : "状态待核对";
  return (
    <section aria-label={title} className="min-w-0 space-y-3 rounded-xl border border-border/70 bg-card/40 p-4 text-ui-sm shadow-2xs">
      <div className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="flex items-center gap-2 text-ui-base font-semibold text-foreground">
            <Icon className="size-4" aria-hidden="true" />{title}
          </h4>
          <span role="status" className="flex items-center gap-1.5 text-ui-xs text-foreground/85">
            <span className={view?.enabled ? "size-1.5 rounded-full bg-emerald-500" : "size-1.5 rounded-full bg-foreground-subtle/60"} />
            {pending ? "处理中…" : status}
          </span>
        </div>
        <p className="leading-relaxed text-foreground/85">{description}</p>
      </div>
      {children}
      {view?.enabled && (
        <Button type="button" variant="destructive" className={grantAction} disabled={pending}
          onClick={() => void change()}>撤销授权</Button>
      )}
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {(view?.enabled || error) && (
        <Button type="button" variant="ghost" className={grantAction} disabled={pending}
          onClick={() => void refresh()}>刷新状态</Button>
      )}
    </section>
  );
}
