// 文件传输状态的显示规则、容量和速率格式。所有数据来自已确认的传输进度。
import { AlertCircleIcon, CheckCircle2Icon, CloudIcon, FileIcon, FileVideoIcon, LoaderIcon, PackageIcon,
  PauseIcon, ShieldCheckIcon, ZapIcon } from "lucide-react";
import type { DirectItem } from "./useDirectFiles";

export type DirectTransferDirection = "upload" | "download";

const VIDEO_EXT_RE = /\.(mp4|mov|m4v|mkv|webm|avi)$/i;

/** 将字节数格式化为紧凑的二进制单位（KiB / MiB / GiB），配合 tabular-nums 防止进度抖动。 */
export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[unitIndex]}`;
}

/** 将实测字节速率格式化为紧凑文本（如 12.4 MiB/s）；无有效速率时返回 null。 */
export function formatTransferRate(bytesPerSecond?: number): string | null {
  if (typeof bytesPerSecond !== "number" || !Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) {
    return null;
  }
  return `${formatByteSize(bytesPerSecond)}/s`;
}

/** 计算当前传输百分比；校验和就绪固定 100%，未知大小时返回 0 避免出现 NaN。 */
export function calcDirectProgress(item: DirectItem): number {
  if (item.phase === "verifying" || item.phase === "ready") return 100;
  if (item.size <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((item.transferred / item.size) * 100)));
}

function resolveFileGlyph(name: string) {
  if (VIDEO_EXT_RE.test(name)) return FileVideoIcon;
  if (name.toLowerCase().endsWith(".apk")) return PackageIcon;
  return FileIcon;
}

interface PhasePresentation {
  label: string;
  barClass: string;
  borderClass: string;
  badgeClass: string;
  statusRole: "alert" | "status";
}

export function getPhasePresentation(
  phase: DirectItem["phase"],
  direction: DirectTransferDirection,
  percent: number,
  route?: DirectItem["route"],
): PhasePresentation {
  const isRelay = route === "relay";
  const verb = direction === "upload" ? "上传" : "下载";
  switch (phase) {
    case "connecting":
      return {
        label: isRelay ? "正在连接云中继…" : "正在建立直连…",
        barClass: "bg-brand/60",
        borderClass: "border-border",
        badgeClass: "text-foreground-subtle",
        statusRole: "status",
      };
    case "transferring":
      return {
        label: `${verb}中 ${percent}%`,
        barClass: "bg-brand",
        borderClass: isRelay ? "border-border-hover" : "border-brand/30",
        badgeClass: isRelay ? "text-foreground" : "text-brand",
        statusRole: "status",
      };
    case "confirmRelay":
      return {
        label: "直连暂不可用",
        barClass: "bg-warning/80",
        borderClass: "border-warning/45",
        badgeClass: "text-warning",
        statusRole: "alert",
      };
    case "paused":
      return {
        label: `已暂停 ${percent}%`,
        barClass: "bg-warning/75",
        borderClass: "border-warning/35",
        badgeClass: "text-warning",
        statusRole: "status",
      };
    case "verifying":
      return {
        label: "正在校验完整性…",
        barClass: "bg-brand",
        borderClass: "border-brand/30",
        badgeClass: "text-brand",
        statusRole: "status",
      };
    case "failed":
      return {
        label: `${verb}失败`,
        barClass: "bg-destructive",
        borderClass: "border-destructive/40",
        badgeClass: "text-destructive",
        statusRole: "alert",
      };
    case "ready":
      return {
        label: direction === "download" ? "下载完成" : "已就绪",
        barClass: "bg-success",
        borderClass: "border-success/35",
        badgeClass: "text-success",
        statusRole: "status",
      };
  }
}

export function PhaseIcon({
  phase,
  name,
  route,
}: {
  phase: DirectItem["phase"];
  name: string;
  route?: DirectItem["route"];
}) {
  if (phase === "connecting") {
    return <LoaderIcon aria-hidden className="mt-0.5 size-4 shrink-0 animate-spin text-brand motion-reduce:animate-none" />;
  }
  if (phase === "confirmRelay") {
    return <CloudIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />;
  }
  if (phase === "verifying") {
    return <ShieldCheckIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-brand" />;
  }
  if (phase === "paused") {
    return <PauseIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />;
  }
  if (phase === "failed") {
    return <AlertCircleIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />;
  }
  if (phase === "ready") {
    return <CheckCircle2Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-success" />;
  }
  if (route === "relay") {
    return <CloudIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-foreground-subtle" />;
  }
  const FileGlyph = resolveFileGlyph(name);
  return <FileGlyph aria-hidden className="mt-0.5 size-4 shrink-0 text-brand" />;
}

/** 路径徽章：非颜色区分当前实际传输路径（设备直连 / GTools 云中继）。 */
export function RouteBadge({ route }: { route?: DirectItem["route"] }) {
  if (!route) return null;
  if (route === "relay") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded bg-surface px-1.5 py-0.5 text-[11px] font-medium text-foreground-subtle">
        <CloudIcon aria-hidden className="size-3 shrink-0" />
        <span>云中继</span>
      </span>
    );
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded bg-surface px-1.5 py-0.5 text-[11px] font-medium text-brand">
      <ZapIcon aria-hidden className="size-3 shrink-0" />
      <span>直连</span>
    </span>
  );
}
