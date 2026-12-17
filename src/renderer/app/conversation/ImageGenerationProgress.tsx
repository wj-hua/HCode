// 仅在生图等待期间挂载。进度是本地展示值，不写回消息，不参与判断生成是否完成。
import { useNowTicker } from "@/components/workflow-graph/use-now-ticker.js";
import "./imageGenerationProgress.css";

const PROGRESS_TICK_MS = 250;
const PROGRESS_TIME_SCALE_MS = 26_000;

/** Codex 仅通知起止时间。前段反馈较快，长任务逐渐放缓，始终为真实结果保留最后一步。 */
function estimatePercent(elapsedMs: number) {
  const remaining = Math.exp(-Math.max(0, elapsedMs) / PROGRESS_TIME_SCALE_MS);
  return Math.min(99, Math.round((1 - remaining) * 100));
}

export function ImageGenerationProgress({ startedAt }: { startedAt: number }) {
  const now = useNowTicker(true, PROGRESS_TICK_MS);
  const percent = estimatePercent(now - startedAt);
  return (
    <div
      className="image-generation-progress"
      role="progressbar"
      aria-label="正在生成图片"
      aria-valuenow={percent}
      aria-valuetext={`预估进度 ${percent}%`}
      title="根据生成用时预估，收到图片后自动展示"
    >
      <span className="image-generation-dots" aria-hidden="true" />
      <span className="image-generation-percent" aria-hidden="true">{percent}%</span>
    </div>
  );
}
