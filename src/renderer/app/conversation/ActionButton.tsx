// 对话正文和图片共用的带键盘提示的操作按钮。
import type { LucideIcon } from "lucide-react";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { Button } from "@/components/ui/button.js";

export function ActionButton({ label, hint, icon: Icon, disabled, onClick }: {
  label: string;
  hint?: string;
  icon: LucideIcon;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <ControlHintTooltip title={label} {...(hint ? { description: hint } : {})}>
      <Button type="button" variant="ghost" size="icon-sm" aria-label={label} disabled={disabled} onClick={onClick}>
        <Icon />
      </Button>
    </ControlHintTooltip>
  );
}
