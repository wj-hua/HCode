// 侧栏分区共用的折叠按钮，展开状态和键盘操作由外层 Collapsible 管理。
import { ChevronRightIcon } from "lucide-react";
import { CollapsibleTrigger } from "@/components/ui/collapsible.js";

export function SidebarSectionTrigger({ title }: { title: string }) {
  return (
    <CollapsibleTrigger asChild>
      <button
        type="button"
        className="group/section-trigger flex h-7 min-w-0 flex-1 items-center gap-1 px-2.5 text-left text-ui-base font-medium text-foreground-subtlest outline-none transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring/30"
      >
        <span className="min-w-0 truncate">{title}</span>
        <ChevronRightIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 opacity-0 transition-opacity group-data-[state=open]/section-trigger:rotate-90 group-hover/purpose-section:opacity-100 group-focus-within/purpose-section:opacity-100 pointer-coarse:opacity-100"
        />
      </button>
    </CollapsibleTrigger>
  );
}
