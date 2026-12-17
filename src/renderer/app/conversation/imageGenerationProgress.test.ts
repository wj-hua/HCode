// 从时间线验证生图进度和普通工作提示互斥，以及结束时原位切换。
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { ConversationRow } from "@hcode/shared/types";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { Timeline } from "./Timeline";
import { loadLocaleMessages } from "@/i18n/localeMessages.js";

beforeAll(() => loadLocaleMessages("zh-CN"));

const base = { turnId: "turn", createdAt: 100_000, createdAtSeq: 1 };
const pending = { ...base, rowId: 2, kind: "assistantText", state: "streaming", generatedImage: {}, text: "正在生成图片…" } as const;

function renderTurn(...content: ConversationRow[]) {
  const rows: ConversationRow[] = [
    { ...base, rowId: 1, kind: "turnHeader", origin: "userInput", executionKind: "agent", state: "running", startedAt: 1 },
    ...content,
  ];
  const timeline = createElement(Timeline, {
    rows, workspacePath: "/project", permissions: {}, running: true, canFork: false, canResend: false, highlightedRowId: null,
  });
  return renderToStaticMarkup(createElement(ZCodeIntlProvider, {
    initialLocale: "zh-CN", children: createElement(TooltipProvider, { children: timeline }),
  }));
}

afterEach(() => vi.restoreAllMocks());

it("每张图独立按开始时间估算，恢复时不重置，也不提前报完成", () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(base.createdAt + 12_000);
  const html = renderTurn(pending, { ...pending, rowId: 3, createdAt: base.createdAt + 9_500 });
  expect(html.match(/role="progressbar"/g)).toHaveLength(2);
  expect(html).toContain("预估");
  expect(html).not.toContain('aria-label="工作中"');
  const values = Array.from(html.matchAll(/aria-valuenow="(\d+)"/g), match => Number(match[1]));
  expect(values[0]).toBeGreaterThan(values[1]!);
  expect(values[1]).toBeGreaterThan(0);
  clock.mockReturnValue(base.createdAt + 600_000);
  expect(renderTurn(pending)).toContain('aria-valuenow="99"');
});

it("出图、失败和中断均释放进度卡，普通请求保留工作提示", () => {
  const ready = renderTurn({ ...pending, state: "complete", generatedImage: { ref: "api/media/signed" } });
  expect(ready).toContain('src="api/media/signed"');
  expect(ready).not.toContain('role="progressbar"');
  for (const state of ["failed", "interrupted"] as const) {
    const html = renderTurn({ ...pending, state, text: "生图已停止" });
    expect(html).not.toContain('role="progressbar"');
    expect(html).toContain("生图已停止");
  }
  expect(renderTurn({ ...pending, generatedImage: undefined, text: "正常回复" })).toContain('aria-label="工作中"');
});
