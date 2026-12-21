/** 右侧只读源码视图。语法和内容来自当前预览，配色和状态栏仅作用于这个阅读区域。 */
import { cleanLastNewline } from "@pierre/diffs";
import { WrapTextIcon } from "lucide-react";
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
  /** 窄屏远程预览传入后，在底部状态栏左侧显示一键换行切换按钮。 */
  onToggleWrap?: () => void;
};

function languageLabel(language: CodePreviewLanguage): string {
  if (language === "text") return "纯文本";
  if (language === ARKTS_LANGUAGE.id) return ARKTS_LANGUAGE.name;
  return bundledLanguagesInfo.find(({ id, aliases }) => id === language || aliases?.includes(language))?.name ?? language;
}

/** 手机窄屏文件/差异预览底部共用的自动换行一键切换按钮。 */
export function PreviewWrapToggleButton({ wrapped, onToggle }: { wrapped: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={wrapped}
      onClick={onToggle}
      className={`inline-flex min-h-8 items-center gap-1.5 rounded-md px-2 py-1 text-ui-sm transition-colors ${wrapped ? "bg-muted text-foreground" : "text-(--file-source-secondary,var(--color-foreground-subtle)) hover:text-foreground"}`}
    >
      <WrapTextIcon className="size-3.5 shrink-0" aria-hidden="true" />
      <span>{wrapped ? "自动换行" : "横向滚动"}</span>
    </button>
  );
}

export function FileSourcePreview({ code, language, mode, onToggleWrap, ...preferences }: FileSourcePreviewProps) {
  // 与行号栏一致，末尾的换行符结束最后一行，自动折行也不增加源码行数。
  const lineCount = useMemo(() => cleanLastNewline(code).split("\n").length, [code]);
  const wrapped = Boolean(preferences.wrapLongLines);

  return (
    <div className="file-source-preview flex h-full min-h-0 flex-col" style={{ colorScheme: mode }}>
      <CodeViewer className="min-h-0 flex-1" code={code} language={language} theme={VSCODE_FILE_THEMES[mode]} {...preferences} />
      <footer className={`flex shrink-0 items-center gap-3 border-t border-border px-3 py-1 text-ui-sm text-(--file-source-secondary) ${onToggleWrap ? "justify-between" : "justify-end"}`}>
        {onToggleWrap ? <PreviewWrapToggleButton wrapped={wrapped} onToggle={onToggleWrap} /> : null}
        <div className="flex items-center gap-3">
          <span className="tabular-nums">{lineCount} 行</span>
          <span>{languageLabel(language)}</span>
        </div>
      </footer>
    </div>
  );
}
