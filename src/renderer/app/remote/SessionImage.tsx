// 保留原生图片节点和加载事件。仅云会话的签名图片在可见时按需取字节，并随节点释放对象地址。
import { useEffect, useRef, useState, type ComponentPropsWithRef } from "react";
import { fetchSessionMedia, sessionMedia } from "./sessionMedia";

type Props = ComponentPropsWithRef<"img">;

export function SessionImage(props: Props) {
  if (!props.src || !sessionMedia(props.src)) return <img {...props} />;
  return <CloudImage key={props.src} {...props} source={props.src} />;
}

function CloudImage({ source, ref, ...props }: Props & { source: string }) {
  const image = useRef<HTMLImageElement | null>(null);
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl: string | undefined;
    let observer: IntersectionObserver | undefined;
    const load = async () => {
      observer?.disconnect();
      try {
        const response = await fetchSessionMedia(source, { signal: controller.signal, credentials: "same-origin" });
        if (!response.ok) throw new Error("图片加载失败");
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        if (!blob.type.startsWith("image/")) throw new Error("图片类型无效");
        // SVG 可携带脚本，新标签打开时不能继承工作台的源。
        if (blob.type.startsWith("image/svg+xml")) {
          const reader = new FileReader();
          reader.onload = () => { if (!controller.signal.aborted) setUrl(String(reader.result)); };
          reader.onerror = () => { if (!controller.signal.aborted) setUrl("data:,"); };
          reader.readAsDataURL(blob);
          return;
        }
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      } catch {
        // 交给原控件的 onError 展示失败和重试，禁止重新写入原 URL 引发第二次下载。
        if (!controller.signal.aborted) setUrl("data:,");
      }
    };
    if (image.current && props.loading === "lazy" && typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) void load();
      }, { rootMargin: "200px" });
      observer.observe(image.current);
    } else void load();
    return () => {
      controller.abort();
      observer?.disconnect();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [source, props.loading]);
  return <img {...props} src={url} ref={node => {
    image.current = node;
    if (typeof ref === "function") return ref(node);
    if (ref) ref.current = node;
  }} />;
}
