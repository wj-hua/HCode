// HCode CLI 调用指南。只展示示例并复制文本，不读项目、不执行命令、不触发模型请求。
import { useEffect, useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { hcode } from "../bridge";

const MAC_SETUP = 'export PATH="/Applications/HCode.app/Contents/Resources/bin:$PATH"';
const STATUS = "hcode status --json";

/** CLI 只接受一行 JSON。引用结束标记，防止粘贴到终端时展开任务中的变量或命令。 */
function withInput(command: string, body: object) {
  // 只保留字段间的空格，便于在窄窗口按字段换行，复制内容仍是一行。
  const input = JSON.stringify(body, null, 2).split("\n").map(line => line.trim()).join(" ");
  return `hcode ${command} --json <<'JSON'\n${input}\nJSON`;
}

/** 同一示例的发起和回查必须使用相同标识，切换设置和指南时也要保持一致。 */
function createExamples() {
  const task = { revision: "替换为当前版本", projectPath: "/你的项目绝对路径", requestId: crypto.randomUUID() };
  return {
    classify: withInput("inference run", {
      version: 1, requestId: crypto.randomUUID(), purpose: "classify", schema: "triage-probe.v1",
      evidence: [{ id: "m1", text: "点击保存后应用崩溃，请帮忙排查。" }], maxOutputTokens: 256,
    }),
    send: withInput("investigation send", { ...task, policy: "diagnose_first", text: "只读排查保存失败的原因。" }),
    get: withInput("investigation get", task),
    open: withInput("investigation open", { ...task, sessionId: "替换为回执中的会话号" }),
  };
}

function Command({ label, command }: { label: string; command: string }) {
  const [state, setState] = useState<"idle" | "copying" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state !== "copied") return;
    const timer = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(timer);
  }, [state]);

  /** 桌面剪贴板确认后再反馈成功，失败时保留整段命令供手动选择。 */
  async function copy() {
    setState("copying");
    try {
      await hcode.invoke("app:copyText", command);
      setState("copied");
    } catch {
      setState("failed");
    }
  }

  return (
    <div className="rounded-lg border border-border/60 bg-surface px-3 py-2">
      <div className="flex items-start gap-2">
        <pre className="min-w-0 flex-1 select-text whitespace-pre-wrap [overflow-wrap:anywhere] py-1 font-mono text-ui-xs leading-relaxed text-foreground"><code>{command}</code></pre>
        <Button type="button" size="sm" variant="ghost" className="min-w-18 focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
          aria-label={`复制${label}`} disabled={state === "copying"} onClick={copy}>
          {state === "copied" ? <Check /> : <Copy />}
          <span aria-live="polite">{state === "copied" ? "已复制" : "复制"}</span>
        </Button>
      </div>
      {state === "failed" && <p role="alert" className="text-destructive">复制失败，请选中命令手动复制。</p>}
    </div>
  );
}

/** 首先提供无费用的状态检查，明确区分会发送材料的命令与仅查询回执的命令。 */
export function HCodeCliGuide() {
  const [examples] = useState(createExamples);
  return (
    <div className="min-w-0 space-y-5 text-ui-sm leading-relaxed text-foreground/85">
      <section className="space-y-2">
        <h4 className="font-semibold text-foreground">检查连接</h4>
        <p>保持 HCode 运行，使用 Node.js 24 或更高版本。在终端查看已启用的模型、推理强度和权限。查询不消耗模型额度。</p>
        <Command label="状态查询命令" command={STATUS} />
        <p>返回的 analysis 和 coding 分别对应轻量分析和编码重任务，值为 null 表示尚未启用。</p>
        {hcode.platform === "darwin" && (
          <details>
            <summary className="cursor-pointer rounded-sm text-foreground underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring">
              终端提示找不到 hcode？
            </summary>
            <p className="my-2">在当前终端运行下方命令后重试。若安装位置不同，请先替换应用路径。</p>
            <Command label="终端路径设置" command={MAC_SETUP} />
          </details>
        )}
      </section>
      <section className="space-y-2 border-t border-border/60 pt-4">
        <h4 className="font-semibold text-foreground">轻量分析</h4>
        <p>启用轻量分析后，运行示例会向模型发送测试消息并消耗额度。返回消息类别、是否需要回复、是否建议排查及依据的消息编号。</p>
        <Command label="轻量分析示例" command={examples.classify} />
        <p>程序调用时，通过标准输入传入一行 JSON，从标准输出读取一行结果。每次新请求使用新的 requestId，可用 uuidgen 生成。</p>
      </section>
      <section className="space-y-2 border-t border-border/60 pt-4">
        <h4 className="font-semibold text-foreground">项目与排查</h4>
        <p>同一系统账号下的本机程序可查询手动添加的项目名和根目录，无需启用模型。不会返回会话列表或消息。</p>
        <Command label="项目目录查询" command="hcode projects list --json" />
        <p>先查询编码权限，记下 revision。若 allowDiagnose 为 false，请换用支持只读排查的来源。</p>
        <Command label="编码权限查询命令" command="hcode investigation status --json" />
        <p>先在编辑器中将 revision 和 projectPath 替换为上一步的版本和项目绝对路径。执行 send 会创建会话并消耗额度。</p>
        <Command label="只读排查示例" command={examples.send} />
        <h5 className="pt-2 font-semibold text-foreground">查询结果与续接</h5>
        <p>用原请求的版本、目录和请求号查询。running 表示仍在处理，超时后先查询，避免重复发送。</p>
        <Command label="回执查询示例" command={examples.get} />
        <p>使用同一授权、目录、请求号和回执中的会话号，在桌面打开对应排查会话。不会发起新任务。</p>
        <Command label="打开排查会话" command={examples.open} />
        <p>状态为 succeeded 后，在同一项目的新 send 请求中加入 resumeSessionId，值取自回执的 sessionId。保持原策略并更换请求号。</p>
        <p>需要写入时，单独开启修复，新建策略为 fix_ready 的任务。每次修复和续接都需在 HCode 确认。</p>
      </section>
    </div>
  );
}
