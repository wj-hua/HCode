// 桌面专属入口。两个任务各自维护模型偏好和授权，不改普通会话的全局设置。
import { GWorkLoopInference } from "./GWorkLoopInference";
import { GWorkLoopInvestigation } from "./GWorkLoopInvestigation";

export function GWorkLoopSettings() {
  return (
    <div className="min-w-0 space-y-4">
      <header className="space-y-1">
        <h3 className="text-base font-semibold">GWorkLoop</h3>
        <p className="text-ui-sm leading-relaxed text-foreground/85">
          本机分别记住两类任务的模型和推理强度，普通会话不受影响。每项需单独启用，退出 HCode 后授权失效。
        </p>
      </header>
      <GWorkLoopInference />
      <GWorkLoopInvestigation />
      <p className="text-ui-xs leading-relaxed text-foreground/85">
        只把令牌交给可信的本机程序。持有排查令牌的程序可以指定本机目录，允许修复后可写入。更换来源、模型或推理强度前请先撤销对应授权。
      </p>
    </div>
  );
}
