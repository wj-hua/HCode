// 用真实时间线验证外部历史快照和本地运行态的提示互斥。
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, expect, it } from "vitest";
import type { TurnHeaderRow } from "@zcode/shared/zcode-protocol-v4";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { loadLocaleMessages } from "@/i18n/localeMessages.js";
import { Timeline } from "./Timeline";

beforeAll(() => loadLocaleMessages("zh-CN"));

function renderSnapshot(state: TurnHeaderRow["state"], sessionKey?: string) {
  const base = { turnId: "turn", createdAt: 100_000, createdAtSeq: 1 };
  const timeline = createElement(Timeline, {
    presentation: { viewId: "view", agent: "codex", projectPath: "/project", sessionId: "external", sessionKey },
    rows: [
      { ...base, rowId: 1, kind: "turnHeader", origin: "userInput", executionKind: "agent", state, startedAt: 1 },
      { ...base, rowId: 2, kind: "userInput", origin: "realUser", text: "请评审" },
      { ...base, rowId: 3, kind: "assistantText", state: "complete", text: "检查结果" },
    ],
    workspacePath: "/project", permissions: {}, running: Boolean(sessionKey), canFork: false, canResend: false, highlightedRowId: null,
  });
  return renderToStaticMarkup(createElement(ZCodeIntlProvider, {
    initialLocale: "zh-CN", children: createElement(TooltipProvider, { children: timeline }),
  }));
}

it("外部末轮待更新时不显示停止，完成和本地续聊后撤下提示", () => {
  const pending = renderSnapshot("running");
  expect(pending).toContain('role="status"');
  expect(pending).toContain("等待外部 Codex 会话更新");
  expect(pending).not.toContain("已停止");
  expect(renderSnapshot("completedSuccess")).not.toContain("等待外部");
  expect(renderSnapshot("running", "local")).not.toContain("等待外部");
  expect(renderSnapshot("completedInterrupted")).toContain("已停止");
});
