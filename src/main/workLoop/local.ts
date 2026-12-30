// 桌面单实例的同账号 CLI 入口。只发布本机地址，业务令牌始终由各自主进程宿主保管。
import type { cliStartup } from "./startup.js";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { listenPrivate } from "../inference/socket.js";
import { failure } from "../inference/protocol.js";
import type { InferenceHost } from "../inference/host.js";
import type { InvestigationHost } from "../investigations/host.js";

const frame = z.union([
  z.strictObject({ version: z.literal(1), scope: z.literal("status") }),
  z.strictObject({ version: z.literal(1), scope: z.enum(["inference", "investigation"]),
    request: z.record(z.string(), z.unknown()) }),
]);

/** 描述文件只做定位。目录和独立 socket 均限制为当前账户，业务请求继续走原有校验及撤权逻辑。 */
export async function startLocalCli(home: string, version: string, analysis: InferenceHost, coding: InvestigationHost,
  development = false, startup?: ReturnType<typeof cliStartup>) {
  const directory = join(home, development ? ".hcode-gworkloop-dev" : ".hcode-gworkloop");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw new Error("发现目录不安全");
  const target = join(directory, "endpoint.json");
  const temporary = join(directory, randomUUID());
  const listener = await listenPrivate("/tmp", async (raw, signal) => {
    const parsed = frame.safeParse(raw);
    if (!parsed.success) return failure("invalid_request");
    const input = parsed.data;
    // 等待对应能力完成重启校验，避免客户端把尚未就绪当成用户撤权。
    if (startup) {
      if (input.scope !== "investigation") await startup.light.ready();
      if (input.scope !== "inference") await startup.heavy.ready();
      signal.throwIfAborted();
    }
    if (input.scope === "status") {
      const light = analysis.status();
      const heavy = coding.status();
      return {
        ok: true, version: 1, desktopVersion: version,
        analysis: light && { source: light.source, model: light.selection, effort: light.effort ?? null },
        coding: heavy && { source: heavy.source, model: heavy.model, effort: heavy.effort ?? null,
          allowFix: heavy.allowFix, allowDiagnose: heavy.allowDiagnose !== false },
      };
    }
    if ("token" in input.request) return failure("invalid_request");
    return input.scope === "inference"
      ? analysis.localRequest(input.request, signal)
      : coding.localRequest(input.request);
  }, () => close());

  let published = false;
  function close() {
    listener.close();
    if (!published) return;
    published = false;
    try {
      unlinkSync(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("本机 CLI 地址清理失败");
    }
  }
  try {
    writeFileSync(temporary, JSON.stringify({ version: 1, path: listener.socket }), { flag: "wx", mode: 0o600 });
    renameSync(temporary, target);
    published = true;
    return { close, available: () => published };
  } catch (error) {
    close();
    throw error;
  }
}
