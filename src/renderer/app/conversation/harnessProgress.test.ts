// 从原生事件经过真实投影器到时间线，验证进度不依赖已收到正文，且回合之间互不干扰。
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { loadLocaleMessages } from "@/i18n/localeMessages.js";
import { HarnessProjector } from "../../../main/agents/harness/projector";
import { Timeline } from "./Timeline";

beforeAll(() => loadLocaleMessages("zh-CN"));

afterEach(() => vi.restoreAllMocks());

function start(withSteps = true) {
  vi.spyOn(Date, "now").mockReturnValue(100000);
  const projector = new HarnessProjector();
  const time = Date.now() - 19000;
  const event = (type: string, data: object = {}) => projector.consume({ type, time, data });
  event("turn/start");
  if (withSteps) event("step/start", { step: 1 });
  event("user/message", { source: { kind: "user" }, content: [{ type: "text", text: "测试" }] });
  function render() {
    const timeline = createElement(Timeline, {
      presentation: { agent: "dsh", projectPath: "/project", viewId: "v" },
      rows: projector.snapshot(), workspacePath: "/project", permissions: {}, running: projector.hasOpenTurn,
      canFork: false, canResend: false, highlightedRowId: null,
    });
    return renderToStaticMarkup(createElement(ZCodeIntlProvider, {
      initialLocale: "zh-CN", children: createElement(TooltipProvider, { children: timeline }),
    }));
  }
  return { projector, event, render };
}

it("首字前等待，按信号展示思考与工具，正文分片不重复刷新阶段", () => {
  const { projector, event, render } = start();
  expect(render()).toContain("等待响应");
  expect(render()).toContain("19 秒");
  expect(render()).not.toContain("思考中");
  projector.progress({ phase: "thinking" });
  expect(render()).toContain("思考中");
  projector.progress({ phase: "preparingTool" });
  expect(render()).toContain("准备调用工具");
  event("tool/call", { callId: "one", name: "bash", arguments: {} });
  event("tool/call", { callId: "two", name: "read", arguments: {} });
  event("tool/result", { message: { toolCallId: "two", content: [] } });
  expect(render()).toContain("正在执行 bash");
  event("tool/result", { message: { toolCallId: "one", content: [] } });
  event("step/start", { step: 2 });
  expect(render()).toContain("第 2 步");
  expect(render()).toContain("等待响应");
  projector.delta("你");
  projector.drain();
  projector.delta("好");
  expect(projector.drain()).toEqual([expect.objectContaining({ op: "append" })]);
  expect(render()).toContain("正在回复");
  event("turn/end", { reason: { kind: "cancelled" } });
  expect(render()).not.toContain("正在回复");
});

it("流式和最终用量只计一次，下一步累计，终态停止计时", () => {
  const { projector, event, render } = start();
  projector.progress({ outputTokens: 20 });
  event("assistant/message", { message: { content: [] }, usage: { inputTokens: 100, outputTokens: 20 } });
  event("step/start", { step: 2 });
  projector.progress({ outputTokens: 7 });
  expect(render()).toContain("输出 27 tokens");
  event("assistant/message", { message: { content: [{ type: "text", text: "完成" }] }, usage: { inputTokens: 200, outputTokens: 7 } });
  event("turn/end", { reason: { kind: "completed" } });
  expect(render()).not.toContain('role="status"');
  expect(render()).toContain("输出 27 tokens");
  event("turn/start");
  event("user/message", { source: { kind: "user" }, content: [] });
  expect(projector.snapshot().findLast((row) => row.kind === "turnHeader")).toMatchObject({ chatProgress: { phase: "waiting" } });
  expect(render()).not.toContain("第 2 步");
});

it("旧桥接连续命令显示各自用途，工具结束后保留进度，不推算模型步数", () => {
  const { projector, event, render } = start(false);
  const first = { description: "统计待整理样本的批次与PDF数量", command: "ls Docs/" };
  const second = { description: "按文件名统计不同报纸名称数量", command: "ls Docs/ | sort -u" };
  event("tool/call", { callId: "one", name: "bash", arguments: JSON.stringify(first) });
  expect(render()).toContain(first.description);
  event("tool/result", { message: { toolCallId: "one", content: [] } });
  event("tool/call", { callId: "two", name: "bash", arguments: JSON.stringify(second) });
  expect(render()).toContain("正在执行命令");
  event("tool/result", { message: { toolCallId: "two", content: [{ type: "text", text: "结果" }] } });
  const html = render();
  expect(html).toContain(first.description);
  expect(html).toContain(second.description);
  expect(html).not.toContain(second.command);
  expect(html).toContain("命令已完成，等待模型回复");
  expect(html).not.toMatch(/第 \d+ 步/);
  expect(projector.snapshot().at(-1)).toMatchObject({ input: second, output: { text: "结果" } });
  projector.progress({ phase: "thinking" });
  expect(render()).toContain("正在思考下一步");
  projector.delta("结果");
  expect(render()).toContain("正在回复");
});

it("对象参数无说明时展示命令，损坏参数不回显，工具失败不误报完成", () => {
  const { event, render } = start();
  event("tool/call", { callId: "one", name: "bash", arguments: { description: " ", command: "pwd" } });
  expect(render()).toContain("pwd");
  event("tool/result", { message: { toolCallId: "one", content: [] } });
  event("tool/call", { callId: "two", name: "bash", arguments: "{bad-input" });
  event("tool/result", { message: { toolCallId: "two", isError: true, content: [] } });
  const html = render();
  expect(html).toContain("工具参数无法解析");
  expect(html).not.toContain("bad-input");
  expect(html).toContain("命令执行失败，等待模型回复");
});
