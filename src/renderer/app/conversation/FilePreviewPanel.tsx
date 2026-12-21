import { ChevronRightIcon, CopyIcon, DownloadIcon, EllipsisIcon, ExternalLinkIcon, EyeIcon, FileCode2Icon, FolderOpenIcon, RefreshCwIcon, WrapTextIcon } from "lucide-react";
import { Fragment, useEffect, useMemo, useState } from "react";
import { MermaidBlock } from "@/components/ai-elements/mermaid-block.js";
import { MessageResponse } from "@/components/ai-elements/message.js";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { HighlightedLightweightDiffPreview } from "@/components/ui/highlighted-lightweight-diff-preview.js";
import { toast } from "@/components/ui/toast.js";
import { FILE_VIEWER_MAX_TEXT_BYTES, buildUnifiedDiff, inferCodeLanguage, inferImageMediaType, type CodeViewerSource } from "@/lib/codeViewer.js";
import { FileDisplayIcon, resolveFileDisplayDescriptor } from "@/lib/fileDisplay.js";
import { isMermaidLanguage } from "@/lib/mermaidLanguage.js";
import { getPathLeaf } from "@/lib/path.js";
import { getPlainTextPatchPreviewLines } from "@/lib/patchDiffPreview.js";
import { ImagePreviewContent, SvgPreviewContent } from "@/previewPaneImageContent.js";
import { resolveTheme } from "@/useTheme.js";
import { MarkdownImage } from "@/components/ai-elements/markdown-image.js";
import { PagedTextPreview } from "./PagedTextPreview";
import { useFilePreviewResult } from "./useFilePreviewResult";
import { hcode, isRemote } from "../bridge";
import { useDirectDownload } from "../remote/useDirectFiles";
import { DirectDownloadBanner } from "../remote/DirectTransferCard";
import { useNarrowRemote, usePortraitNarrowRemote } from "../remote/useNarrowRemote";
import { errorMessage } from "../store/appStore";
import { useUiStore } from "../store/uiStore";
import { useFilePreview } from "./FilePreviewContext";
import { formatCompactDirectoryPath, resolveFilePreviewWrapLongLines } from "./filePreviewPresentation";
import { FileSourcePreview, PreviewWrapToggleButton } from "./FileSourcePreview";
import { SidePanel } from "./SidePanel";
import { HtmlPreviewContent } from "./HtmlPreviewContent";

type ViewMode = "preview" | "code";

const isSvgPath = (path?: string) => path?.toLowerCase().endsWith(".svg") ?? false;
const openExternal = (url: string) => void hcode.invoke("app:openExternal", url);
const copyText = (text: string) => {
  void hcode.invoke("app:copyText", text).then(() => toast("已复制"));
};

/** 工作区内的文件显示为「项目 › 目录 › 文件」，外部文件按绝对路径分段，与 ZCode 预览面板一致。 */
function buildBreadcrumb(path: string, workspacePath?: string) {
  const normalized = path.replace(/\\/g, "/");
  const root = workspacePath?.replace(/\\/g, "/").replace(/\/+$/, "");
  const inWorkspace = !!root && normalized.startsWith(`${root}/`);
  const segments = (inWorkspace ? normalized.slice(root.length + 1) : normalized).split("/").filter(Boolean);
  return {
    rootLabel: inWorkspace ? getPathLeaf(root) : "/",
    relativePath: inWorkspace ? segments.join("/") : path,
    parents: segments.slice(0, -1),
    fileLabel: segments.at(-1) ?? getPathLeaf(path),
  };
}

export function FilePreviewPanel({ source, onClose }: { source: CodeViewerSource; onClose: () => void }) {
  const preview = useFilePreview();
  const narrow = useNarrowRemote();
  const portraitNarrow = usePortraitNarrowRemote();
  const [revision, setRevision] = useState(0);
  const [actionError, setActionError] = useState<string | null>(null);
  const [markdownViewMode, setMarkdownViewMode] = useState<ViewMode>("preview");
  const [svgViewMode, setSvgViewMode] = useState<ViewMode>("preview");
  const [htmlViewMode, setHtmlViewMode] = useState<ViewMode>("preview");
  const [wrapOverride, setWrapOverride] = useState<boolean | null>(null);
  const settings = useUiStore((state) => state.codePreviewSettings);
  const theme = useUiStore((state) => state.theme);
  const [systemDark, setSystemDark] = useState(() => window.matchMedia("(prefers-color-scheme: dark)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => setSystemDark(mq.matches);
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  // 横竖屏切换时恢复跟随当前方向的默认换行策略，避免切横屏后仍锁在旧方向的覆盖态。
  useEffect(() => {
    setWrapOverride(null);
  }, [portraitNarrow]);
  const mode = theme === "system" ? (systemDark ? "dark" : "light") : resolveTheme(theme);
  const previewTheme = mode === "dark" ? settings.darkTheme : settings.lightTheme;
  const wrapLongLines = resolveFilePreviewWrapLongLines({
    userOverride: wrapOverride,
    defaultWrap: settings.wrapLongLines,
    portraitNarrow,
  });
  const effectiveCodePreviewSettings = useMemo(
    () => (settings.wrapLongLines === wrapLongLines ? settings : { ...settings, wrapLongLines }),
    [settings, wrapLongLines],
  );
  const toggleWrapLongLines = () => setWrapOverride(!wrapLongLines);
  const path = source.path;
  const workspacePath = source.workspacePath ?? preview?.workspacePath;
  const breadcrumb = useMemo(() => path ? buildBreadcrumb(path, workspacePath) : null, [path, workspacePath]);
  const patch = useMemo(() => source.type === "patch" ? source.patch
    : source.type === "multi-file-diff" ? buildUnifiedDiff(source.beforeContent, source.afterContent, source.title) : null, [source]);
  const inlineTooLarge = useMemo(() => {
    const text = source.type === "text" ? source.content : patch;
    return text ? new TextEncoder().encode(text).byteLength > FILE_VIEWER_MAX_TEXT_BYTES : false;
  }, [source, patch]);
  const lines = useMemo(() => patch ? getPlainTextPatchPreviewLines(patch) : [], [patch]);
  const readsFile = source.type !== "text" && source.type !== "patch" && source.type !== "multi-file-diff";
  const canToggleHtml = readsFile && !!path && /\.html?$/i.test(path);
  const showsHtmlPage = canToggleHtml && htmlViewMode === "preview";
  // SVG 按文本读取，以便在预览和源码之间切换。
  const imageType = readsFile && !isSvgPath(path) ? inferImageMediaType(path) : null;

  const result = useFilePreviewResult(readsFile ? path : undefined, workspacePath, breadcrumb?.relativePath,
    imageType, showsHtmlPage, canToggleHtml, revision);
  // 仅针对当前预览的真实文件路径接入云端直传下载，不提供任意路径输入。
  const directDownload = useDirectDownload(path, workspacePath);
  const isDirectoryNotice = result?.kind === "notice" && result.directory === true;
  const canDirectDownload = directDownload.enabled && Boolean(path) && result?.kind !== "missing" && !isDirectoryNotice;

  const perform = async (channel: "app:showInFinder" | "app:openPath") => {
    if (!path) return;
    setActionError(null);
    try {
      await hcode.invoke(channel, path);
    } catch (error) {
      setActionError(errorMessage(error));
    }
  };
  const content = source.type === "text" ? source.content : result?.kind === "text" ? result.content : undefined;
  const language = source.type === "text" ? source.language : inferCodeLanguage(path, content ?? patch ?? undefined);
  const canToggleMarkdown = content !== undefined && language === "markdown";
  const canToggleSvg = content !== undefined && isSvgPath(path);
  const canToggleWrap = Boolean(patch) || (content !== undefined && !isMermaidLanguage(language)
    && !(canToggleMarkdown && markdownViewMode === "preview") && !(canToggleSvg && svgViewMode === "preview")
    && !(canToggleHtml && htmlViewMode === "preview"));
  const hasViewOptions = canToggleMarkdown || canToggleSvg || canToggleWrap;

  const renderBody = () => {
    if (inlineTooLarge) {
      if (canDirectDownload && !directDownload.item) {
        return (
          <div className="space-y-3 p-4">
            <p role="status" className="text-ui-sm text-foreground-subtle">工具内容超过 256 KiB 预览上限。{path ? "请用默认应用打开文件。" : "请在工具卡片中查看。"}</p>
            <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={directDownload.start}>
              <DownloadIcon className="size-3.5 text-brand" />直传下载到本机
            </Button>
          </div>
        );
      }
      return <p role="status" className="p-4 text-ui-sm text-foreground-subtle">工具内容超过 256 KiB 预览上限。{path ? "请用默认应用打开文件。" : "请在工具卡片中查看。"}</p>;
    }
    if (patch) {
      return (
        <div className="flex h-full min-h-0 flex-col">
          <HighlightedLightweightDiffPreview
            className="min-h-0 flex-1"
            codePreviewSettings={effectiveCodePreviewSettings}
            language={language}
            lines={lines}
            path={path}
            theme={previewTheme}
          />
          {narrow ? (
            <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-border bg-background px-3 py-1 text-ui-sm text-foreground-subtle">
              <PreviewWrapToggleButton wrapped={wrapLongLines} onToggle={toggleWrapLongLines} />
              <span className="tabular-nums">{lines.length} 行</span>
            </footer>
          ) : null}
        </div>
      );
    }
    if (result?.kind === "missing") {
      return <div className="space-y-2 p-4"><p>文件不存在或无法访问。</p>
        {result.candidates.length > 0 && <p>项目内有路径匹配的文件，请选择：</p>}
        {result.candidates.map(candidate => <button key={candidate} className="block text-left text-brand underline"
          onClick={() => preview?.onOpenFileLink({ path: candidate, label: candidate, htmlSuffix: source.type === "file" ? source.htmlSuffix : undefined })}>{candidate}</button>)}
      </div>;
    }
    if (!showsHtmlPage && result?.kind === "paged") return <PagedTextPreview key={revision} path={path!} first={result.page} />;
    if (result?.kind === "remoteImage") return <div className="space-y-3 p-4">
      <MarkdownImage src={result.url} alt={source.title} />
    </div>;
    if (result?.kind === "pdf") {
      // 侧栏默认收起缩略图，保留原生阅读器的翻页和缩放工具。
      return <iframe title={`${source.title} PDF 预览`} src={`${result.url}#navpanes=0`}
        referrerPolicy="no-referrer" className="block h-full w-full border-0" />;
    }
    if (result?.kind === "image") {
      return <ImagePreviewContent title={source.title} imageSource={result.url} sourcePath={path} />;
    }
    if (showsHtmlPage && result?.kind === "html") {
      return <HtmlPreviewContent suffix={source.type === "file" ? source.htmlSuffix : undefined} proof={source.type === "file" ? source.htmlProof : undefined} path={path!} workspacePath={workspacePath} revision={revision} title={source.title} />;
    }
    if (content === undefined) {
      const notice = !readsFile ? "该工具没有可显示的差异。" : result?.kind === "notice" ? result.notice : imageType ? "正在读取图片…" : "正在读取文件…";
      if (result?.kind === "notice" && canDirectDownload && !directDownload.item) {
        return (
          <div className="space-y-3 p-4">
            <p role="status" className="text-ui-sm text-foreground-subtle">{notice}</p>
            <Button type="button" variant="outline" size="sm" className="gap-1.5" onClick={directDownload.start}>
              <DownloadIcon className="size-3.5 text-brand" />直传下载到本机
            </Button>
          </div>
        );
      }
      return <p role="status" className="p-4 text-ui-sm text-foreground-subtle">{notice}</p>;
    }
    if (!content.length) return <p role="status" className="p-4 text-ui-sm text-foreground-subtle">这是一个空文件。</p>;
    if (canToggleMarkdown && markdownViewMode === "preview") {
      return (
        <div className="p-4">
          <MessageResponse
            className="min-w-0 break-words"
            theme={theme}
            codePreviewSettings={effectiveCodePreviewSettings}
            documentPath={path}
            workspacePath={workspacePath}
            onOpenFileLink={preview?.onOpenFileLink}
            onOpenCodeViewer={preview?.onOpenCodeViewer}
            onOpenExternalUrl={openExternal}
          >
            {content}
          </MessageResponse>
        </div>
      );
    }
    if (canToggleSvg && svgViewMode === "preview") return <SvgPreviewContent title={source.title} svgContent={content} />;
    if (isMermaidLanguage(language)) {
      return <div className="p-4"><MermaidBlock code={content} theme={theme} className="rounded-xl border border-border" /></div>;
    }
    return (
      <FileSourcePreview
        code={content}
        language={language}
        mode={mode}
        showLineNumbers={settings.showLineNumbers}
        wrapLongLines={wrapLongLines}
        fontSizePx={settings.fontSizePx}
        onToggleWrap={narrow ? toggleWrapLongLines : undefined}
      />
    );
  };

  const title = breadcrumb ? (
    narrow ? (
      // 手机窄屏取消逐段压缩面包屑，主行完整展示文件名，次行以紧凑目录路径辅助定位。
      <span className="flex min-w-0 flex-col leading-tight" title={path}>
        <span className="inline-flex min-w-0 items-center gap-1 text-ui-base font-medium text-foreground">
          <FileDisplayIcon src={resolveFileDisplayDescriptor(path!).fileIconSrc} size={14} className="shrink-0" />
          <span className="truncate">{breadcrumb.fileLabel}</span>
        </span>
        <span className="truncate text-[11px] font-normal text-foreground-subtle">
          {formatCompactDirectoryPath(breadcrumb)}
        </span>
      </span>
    ) : (
      <span className="flex min-w-0 items-center gap-0.5 text-ui-base font-normal text-foreground-subtle" title={path}>
        <span className="min-w-0 truncate">{breadcrumb.rootLabel}</span>
        {breadcrumb.parents.map((segment, index) => (
          <Fragment key={`${segment}-${index}`}>
            <ChevronRightIcon className="size-3.5 shrink-0 text-foreground-subtlest" />
            <span className="min-w-0 truncate">{segment}</span>
          </Fragment>
        ))}
        <ChevronRightIcon className="size-3.5 shrink-0 text-foreground-subtlest" />
        {/* 空间不足时先压缩目录段，尽量保留文件名完整。 */}
        <span className="inline-flex min-w-0 max-w-full shrink-0 items-center gap-1 font-medium text-foreground">
          <FileDisplayIcon src={resolveFileDisplayDescriptor(path!).fileIconSrc} size={14} className="shrink-0" />
          <span className="truncate">{breadcrumb.fileLabel}</span>
        </span>
      </span>
    )
  ) : source.title;

  const actions = (
    <>
      {canToggleHtml ? (
        <div role="group" aria-label="HTML 查看方式" className="flex shrink-0 items-center rounded-md border border-border p-0.5">
          <Button variant={htmlViewMode === "preview" ? "secondary" : "ghost"} size="sm" aria-pressed={htmlViewMode === "preview"} onClick={() => setHtmlViewMode("preview")}>页面</Button>
          <Button variant={htmlViewMode === "code" ? "secondary" : "ghost"} size="sm" aria-pressed={htmlViewMode === "code"} onClick={() => setHtmlViewMode("code")}>源码</Button>
        </div>
      ) : null}
      {!isRemote && !readsFile && path ? (
        <Button variant="ghost" size="sm" className="gap-1 text-foreground-subtle hover:text-foreground" onClick={() => preview?.onOpenFileLink({ path, label: getPathLeaf(path) })}>
          <FileCode2Icon className="size-3.5" />查看文件
        </Button>
      ) : null}
      {canDirectDownload && !directDownload.item ? (
        <Button
          type="button"
          variant="ghost"
          size={narrow ? "icon-sm" : "sm"}
          title="直连优先下载到本机（直连不可用时可回退云中继）"
          aria-label="直连优先下载到本机"
          className="gap-1 text-brand hover:text-brand"
          onClick={directDownload.start}
        >
          <DownloadIcon className="size-3.5" />
          {narrow ? null : <span>直传下载</span>}
        </Button>
      ) : null}
      {readsFile && path ? (
        <Button variant="ghost" size="icon-sm" title="刷新" aria-label="刷新文件预览" onClick={() => setRevision((value) => value + 1)}><RefreshCwIcon /></Button>
      ) : null}
      {hasViewOptions || path ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-sm" title="更多" aria-label="更多"><EllipsisIcon /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            {canToggleMarkdown ? (
              <>
                <DropdownMenuLabel>Markdown</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={markdownViewMode} onValueChange={(value) => setMarkdownViewMode(value as ViewMode)}>
                  <DropdownMenuRadioItem value="preview"><EyeIcon className="size-4" />预览</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="code"><FileCode2Icon className="size-4" />源码</DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </>
            ) : null}
            {canToggleSvg ? (
              <>
                <DropdownMenuLabel>SVG</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={svgViewMode} onValueChange={(value) => setSvgViewMode(value as ViewMode)}>
                  <DropdownMenuRadioItem value="preview"><EyeIcon className="size-4" />预览</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="code"><FileCode2Icon className="size-4" />源码</DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </>
            ) : null}
            {canToggleWrap ? (
              <>
                {canToggleMarkdown || canToggleSvg ? <DropdownMenuSeparator /> : null}
                <DropdownMenuCheckboxItem checked={wrapLongLines} onCheckedChange={(checked) => setWrapOverride(Boolean(checked))}>
                  <WrapTextIcon className="size-4" />自动换行
                </DropdownMenuCheckboxItem>
              </>
            ) : null}
            {path && breadcrumb ? (
              <>
                {hasViewOptions ? <DropdownMenuSeparator /> : null}
                <DropdownMenuItem onSelect={() => copyText(path)}><CopyIcon className="size-4" />复制绝对路径</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => copyText(breadcrumb.relativePath)}><CopyIcon className="size-4" />复制相对路径</DropdownMenuItem>
                {!isRemote ? <DropdownMenuItem onSelect={() => void perform("app:showInFinder")}><FolderOpenIcon className="size-4" />在 Finder 中显示</DropdownMenuItem> : null}
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {!isRemote && path ? (
        <Button variant="ghost" size="icon-sm" title="用默认应用打开" aria-label="用默认应用打开" onClick={() => void perform("app:openPath")}><ExternalLinkIcon /></Button>
      ) : null}
    </>
  );

  return (
    <SidePanel label="文件预览面板" title={title} onClose={onClose} actions={actions} docked>
      {actionError ? <p role="alert" className="shrink-0 break-words border-b border-border px-4 py-2 text-ui-sm text-destructive">打开失败：{actionError}</p> : null}
      {directDownload.enabled && directDownload.item ? (
        <DirectDownloadBanner
          item={directDownload.item}
          onPause={directDownload.pause}
          onResume={directDownload.resume}
          onCancel={directDownload.cancel}
          onConfirmRelay={directDownload.confirmRelay}
          onSave={directDownload.save}
        />
      ) : null}
      <div className={`min-h-0 flex-1 ${canToggleWrap && wrapLongLines ? "overflow-y-auto overflow-x-hidden" : "overflow-auto"}`}>{renderBody()}</div>
    </SidePanel>
  );
}
