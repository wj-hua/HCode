/** 右侧只读源码视图。语法和内容来自当前预览，配色和状态栏仅作用于这个阅读区域。 */
import { cleanLastNewline } from "@pierre/diffs";
import { useMemo } from "react";
import { bundledLanguagesInfo } from "shiki/langs";
import { CodeViewer, type CodeViewerProps } from "@/components/ui/code-viewer.js";
import { ARKTS_LANGUAGE } from "@/lib/arktsLanguage.js";
import { VSCODE_FILE_THEMES } from "@/lib/codePreviewPreferences.js";
import type { CodePreviewLanguage } from "@/lib/codeViewer.js";
import type { ResolvedTheme } from "@/useTheme.js";

type FileSourcePreviewProps = Pick<CodeViewerProps, "code" | "showLineNumbers" | "wrapLongLines" | "fontSizePx"> & {
  language: CodePreviewLanguage;
  mode: ResolvedTheme;
};

function languageLabel(language: CodePreviewLanguage): string {
  if (language === "text") return "纯文本";
  if (language === ARKTS_LANGUAGE.id) return ARKTS_LANGUAGE.name;
  return bundledLanguagesInfo.find(({ id, aliases }) => id === language || aliases?.includes(language))?.name ?? language;
}

export function FileSourcePreview({ code, language, mode, ...preferences }: FileSourcePreviewProps) {
  // 与行号栏一致，末尾的换行符结束最后一行，自动折行也不增加源码行数。
  const lineCount = useMemo(() => cleanLastNewline(code).split("\n").length, [code]);

  return (
    <div className="file-source-preview flex h-full min-h-0 flex-col" style={{ colorScheme: mode }}>
      <CodeViewer className="min-h-0 flex-1" code={code} language={language} theme={VSCODE_FILE_THEMES[mode]} {...preferences} />
      <footer className="flex shrink-0 items-center justify-end gap-3 border-t border-border px-3 py-1 text-ui-sm text-(--file-source-secondary)">
        <span className="tabular-nums">{lineCount} 行</span>
        <span>{languageLabel(language)}</span>
      </footer>
    </div>
  );
}
