// HCode CLI 的桌面设置入口。两个任务各自维护模型偏好和授权，不改普通会话的全局设置。
import { useEffect, useState } from "react";
import { BookOpen, SlidersHorizontal } from "lucide-react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import { HCodeCliGuide } from "./HCodeCliGuide";
import { hcode } from "../bridge";
import { GWorkLoopInference } from "./GWorkLoopInference";
import { GWorkLoopInvestigation } from "./GWorkLoopInvestigation";

export const HCODE_CLI_TITLE = "HCode CLI";

function connectionLabel(available?: boolean) {
  if (available === undefined) return "正在检测本机 CLI…";
  return available ? "本机 CLI 已就绪" : "本机 CLI 不可用，请检查权限后重启 HCode";
}

export function GWorkLoopSettings() {
  const [available, setAvailable] = useState<boolean>();
  useEffect(() => {
    let active = true;
    void hcode.invoke("workloop:available").then(
      value => { if (active) setAvailable(value); },
      () => { if (active) setAvailable(false); },
    );
    return () => { active = false; };
  }, []);
  return (
    <div className="min-w-0 space-y-4">
      <header className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-base font-semibold">{HCODE_CLI_TITLE}</h3>
          <span role="status" className="text-ui-xs">{connectionLabel(available)}</span>
        </div>
        <p className="text-ui-sm leading-relaxed text-foreground/85">
          通过命令行查询状态、分类消息、发起和续接项目排查。同一系统账号下的程序可使用已启用的能力并消耗额度，排查时可能向模型发送项目内容。重启后自动恢复已启用的轻量分析和只读排查。修复权限仅本次有效。
        </p>
      </header>
      <Tabs defaultValue="settings" className="min-w-0 gap-4">
        <TabsList aria-label="HCode CLI" className="max-w-full border border-border/60 bg-surface">
          <TabsTrigger value="settings" className="px-3 data-[state=active]:bg-background data-[state=active]:shadow-sm motion-reduce:transition-none"><SlidersHorizontal />能力配置</TabsTrigger>
          <TabsTrigger value="guide" className="px-3 data-[state=active]:bg-background data-[state=active]:shadow-sm motion-reduce:transition-none"><BookOpen />调用指南</TabsTrigger>
        </TabsList>
        {/* 查看示例不应丢失正在编辑的模型选择、修复选项或回查用的请求号。 */}
        <TabsContent value="settings" forceMount className="min-w-0 space-y-4 data-[state=inactive]:hidden">
          <GWorkLoopInference />
          <GWorkLoopInvestigation />
          <p className="text-ui-xs leading-relaxed text-foreground/85">
            撤销授权会取消自动恢复。若重启后显示未启用，请核对来源、模型和推理强度后重新启用。
          </p>
        </TabsContent>
        <TabsContent value="guide" forceMount className="min-w-0 data-[state=inactive]:hidden">
          <HCodeCliGuide />
        </TabsContent>
      </Tabs>
    </div>
  );
}
