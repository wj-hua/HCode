import { ArrowRightIcon, ChevronRightIcon, CircleCheckIcon, CircleIcon, CircleMinusIcon, CircleXIcon, ListTodoIcon } from "lucide-react";
import type { ZCodePlanStep } from "@zcode/shared";
import { useMemo } from "react";
import { cn } from "@/components/lib/utils.js";
import type { Conversation } from "../store/appStore";
import { selectTaskList } from "./taskList";

const STATUS_TEXT: Record<ZCodePlanStep["status"], string> = {
  pending: "待完成",
  in_progress: "进行中",
  completed: "已完成",
  skipped: "已跳过",
  failed: "失败",
};

const STATUS_ICON: Record<ZCodePlanStep["status"], typeof CircleIcon> = {
  pending: CircleIcon,
  in_progress: ArrowRightIcon,
  completed: CircleCheckIcon,
  skipped: CircleMinusIcon,
  failed: CircleXIcon,
};

const ICON_CLASS: Record<ZCodePlanStep["status"], string> = {
  pending: "text-foreground-subtlest",
  in_progress: "text-foreground",
  completed: "text-success",
  skipped: "text-foreground-subtlest",
  failed: "text-destructive",
};

const TITLE_CLASS: Record<ZCodePlanStep["status"], string> = {
  pending: "text-foreground-subtle",
  in_progress: "text-foreground",
  completed: "text-foreground-subtlest line-through",
  skipped: "text-foreground-subtlest line-through",
  failed: "text-destructive",
};

export function TaskListPanel({ conversation }: { conversation: Conversation }) {
  const plan = useMemo(() => selectTaskList(conversation), [conversation.agent, conversation.rows, conversation.runState]);
  if (!plan || conversation.loading || conversation.loadError) return null;

  const extras = [
    plan.failed > 0 ? `${plan.failed} 失败` : null,
    plan.skipped > 0 ? `${plan.skipped} 跳过` : null,
  ].filter(Boolean);

  return (
    <section aria-label="任务清单" className="mb-2 rounded-xl border border-border/60 bg-surface/40">
      <details key={`${conversation.viewId}:${plan.turnId}`} className="group">
        <summary className="flex cursor-pointer list-none items-center gap-2 rounded-xl px-3 py-2 text-ui-sm outline-none hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
          <ListTodoIcon className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
          <span className="shrink-0 text-foreground-subtle">
            已完成 {plan.completed} / {plan.steps.length}
            {extras.length > 0 ? ` · ${extras.join(" · ")}` : ""}
          </span>
          <span className="min-w-0 flex-1 truncate text-foreground" title={plan.current}>{plan.current}</span>
          <ChevronRightIcon className="size-3.5 shrink-0 text-foreground-subtle group-open:rotate-90" aria-hidden="true" />
        </summary>
        <ul className="max-h-48 space-y-1 overflow-y-auto border-t border-border/60 px-3 py-2 text-ui-sm">
          {plan.steps.map((step, index) => {
            const Icon = STATUS_ICON[step.status];
            return (
              <li key={`${step.id}:${index}`} className="flex min-w-0 items-start gap-2 py-1">
                <Icon className={cn("mt-0.5 size-3.5 shrink-0", ICON_CLASS[step.status])} aria-hidden="true" />
                <span className="sr-only">{STATUS_TEXT[step.status]}：</span>
                <span className={cn("min-w-0 whitespace-pre-wrap break-words", TITLE_CLASS[step.status])}>{step.title}</span>
              </li>
            );
          })}
        </ul>
      </details>
    </section>
  );
}
