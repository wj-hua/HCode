/** 管理隔离预览租约，云直连可用时仅向本次预览的沙箱交付静态资源。 */
import { useEffect, useState, useRef } from "react";
import type { HtmlPreviewLease } from "@hcode/shared/htmlPreview";
import { deliverPreview, previewBundle } from "../remote/sessionPreview";
import { errorMessage } from "../store/appStore";
import { hcode, remoteBridge } from "../bridge";

export function HtmlPreviewContent({ path, workspacePath, revision, title, proof, suffix = "" }: {
  path: string; workspacePath?: string; revision: number; title: string; suffix?: string; proof?: import("@hcode/shared/htmlPreview").HtmlPreviewProof;
}) {
  const [error, setError] = useState<string | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [preview, setPreview] = useState<{ url: string; bundle?: Awaited<ReturnType<typeof previewBundle>> } | null>(null);
  useEffect(() => {
    if (!preview?.bundle || !frame.current) return;
    const controller = new AbortController();
    deliverPreview(frame.current, new URL(preview.url + suffix, document.baseURI), preview.bundle, controller.signal,
      () => setError("隔离页面加载超时，请刷新预览"));
    return () => controller.abort();
  }, [preview, suffix]);
  useEffect(() => {
    let active = true;
    let current: HtmlPreviewLease | undefined;
    const release = (id: string) => {
      void hcode.invoke("fs:releaseHtmlPreview", id).catch(reason => console.error("释放 HTML 预览失败", reason));
    };
    const controller = new AbortController();
    setPreview(null);
    setError(null);
    const load = async () => {
      try {
        const result = await hcode.invoke("fs:createHtmlPreview", path, workspacePath, proof);
        if (!active) { release(result.id); return; }
        current = result;
        const bundle = remoteBridge?.resources ? await previewBundle(remoteBridge.resources, result, controller.signal) : undefined;
        if (active) setPreview({ url: result.url, bundle });
      } catch (reason) {
        if (active) setError(errorMessage(reason));
      }
    };
    void load();
    return () => { active = false; controller.abort(); if (current) release(current.id); };
  }, [path, workspacePath, revision, proof]);
  if (error) return <p role="alert" className="p-4 text-ui-sm text-destructive">页面预览失败：{error}</p>;
  if (!preview) return <p role="status" className="p-4 text-ui-sm text-foreground-subtle">正在加载页面…</p>;
  return <iframe title={`${title} 页面预览`} ref={frame} src={preview.bundle ? undefined : preview.url + suffix} sandbox="allow-scripts" referrerPolicy="no-referrer" className="block h-full w-full border-0 bg-white" />;
}
