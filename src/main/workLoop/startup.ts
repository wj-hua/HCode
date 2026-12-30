// 仅桌面端可以记住 CLI 能力。启用意图独立于通用偏好，不能由远程设置、旧模型偏好或普通聊天写入。
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CODING_SOURCES, type WorkLoopCli, type WorkLoopCodingSource } from "../../shared/inference.js";
import type { InferenceHost } from "../inference/host.js";
import type { InvestigationHost } from "../investigations/host.js";

const savedSchema = z.strictObject({
  source: z.enum(Object.keys(CODING_SOURCES) as WorkLoopCodingSource[]),
  model: z.string().min(1),
  effort: z.string().min(1).optional(),
});
type Saved = z.infer<typeof savedSchema>;
type Grant = { revision: string; source: WorkLoopCodingSource; effort?: string };
interface Host<Result extends Grant, Status extends Grant> {
  enable(input: unknown): Promise<Result>;
  status(): Status | null;
  revoke(): void;
}

/** 只持久化通过宿主校验的白名单字段，临时文件与目标同目录，避免中断留下半份配置。 */
function save(path: string, config: Saved) {
  const temp = path + "." + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify(config), { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function capability<Result extends Grant, Status extends Grant>(
  path: string, host: Host<Result, Status>, project: (grant: Result) => Saved | null,
  toInput: (saved: Saved) => unknown,
) {
  let remembered: Saved | undefined;
  let generation = 0;
  // CLI 地址比桌面窗口先发布。第一条查询也必须等窗口就绪后的恢复结果。
  const pending = Promise.withResolvers<void>();

  function forget() {
    rmSync(path, { force: true });
    remembered = undefined;
  }

  /** 先取消校验和在途任务。删除失败反馈给桌面，不能显示撤销成功。 */
  function revoke() {
    generation++;
    host.revoke();
    forget();
  }

  /** 显式启用时先清除旧选择。修复独占来源没有可恢复的权限。 */
  async function enable(input: unknown) {
    revoke();
    const current = generation;
    const grant = await host.enable(input);
    if (current !== generation || host.status()?.revision !== grant.revision) throw new Error("授权已变更");
    const config = project(grant);
    if (config) {
      try {
        save(path, config);
        remembered = config;
      } catch {
        host.revoke();
        throw new Error("无法保存本机 CLI 配置，已停用该能力");
      }
    }
    return grant;
  }

  /** 重新经过宿主的模型、档位与权限检查。失败仅清除本项，不换模型、不在后台循环重试。 */
  async function restoreSaved() {
    const current = generation;
    try {
      const raw = readFileSync(path, "utf8");
      remembered = savedSchema.parse(JSON.parse(raw));
      await host.enable(toInput(remembered));
    } catch (error) {
      if (current !== generation || (!remembered && (error as NodeJS.ErrnoException).code === "ENOENT")) return;
      console.warn("HCode CLI 未能恢复一项能力，请在偏好设置中核对来源和模型并重新启用");
      try {
        revoke();
      } catch {
        console.warn("无法移除失效的 CLI 启用配置，请检查本机目录权限");
      }
    }
  }

  return {
    enable, revoke,
    status: () => host.status(),
    restore() { return restoreSaved().finally(() => pending.resolve()); },
    ready: () => pending.promise,
    skipRestore: () => pending.resolve(),
    invalidate(matches: (saved: Saved) => boolean) {
      if (remembered && matches(remembered)) revoke();
    },
    // 退出只中止本次运行，避免把正常关机视为用户撤销。
    shutdown() { generation++; host.revoke(); pending.resolve(); },
  };
}

/** 两项并行恢复。修改工具路径或渠道时还要作废尚未完成启用的请求。 */
export function cliStartup(root: string, analysis: InferenceHost, coding: InvestigationHost) {
  const light = capability(join(root, "cli-analysis.json"), analysis,
    ({ source, selection, effort }) => ({ source, model: selection, effort }),
    ({ source, model, effort }) => ({ source, selection: model, effort }));
  const heavy = capability(join(root, "cli-coding.json"), coding,
    ({ source, model, effort, allowDiagnose }) => allowDiagnose === false ? null : { source, model, effort },
    saved => ({ ...saved, allowFix: false }));
  function invalidate(matches: (saved: Saved) => boolean) {
    light.invalidate(matches);
    heavy.invalidate(matches);
  }
  return {
    light, heavy,
    restore: () => Promise.all([light.restore(), heavy.restore()]),
    skipRestore() { light.skipRestore(); heavy.skipRestore(); },
    shutdown() { light.shutdown(); heavy.shutdown(); },
    invalidateCli(source: WorkLoopCli) {
      if (source !== "agy") analysis.revokeCli(source);
      coding.revokeCli(source);
      invalidate(saved => saved.source === source);
    },
    invalidateChannel(id: string) {
      analysis.revoke(id);
      coding.revokeChannel(id);
      invalidate(saved => saved.source === "api" && saved.model.startsWith(id + "/"));
    },
  };
}
