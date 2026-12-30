// 本机命令的定位与状态契约。仅信任当前账号的私有目录、普通文件和 Unix socket。
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

const descriptor = z.strictObject({ version: z.literal(1), path: z.string().regex(/^\/tmp\/hci-[\w-]{6}\/v1$/) });
const label = z.string().min(1).max(256);
const choice = { source: label, model: label, effort: label.nullable() };
export const overview = z.strictObject({
  ok: z.literal(true), version: z.literal(1), desktopVersion: label,
  analysis: z.strictObject(choice).nullable(),
  coding: z.strictObject({ ...choice, allowFix: z.boolean(), allowDiagnose: z.boolean() }).nullable(),
});

/** 每次命令重新解析，避免把内容发到上一次桌面进程。禁止链接、管道、公开可读或其他用户的文件。 */
export async function desktopSocket() {
  const uid = process.getuid?.();
  const directory = join(homedir(), process.env.HCODE_CLI_DEV === "1" ? ".hcode-gworkloop-dev" : ".hcode-gworkloop");
  const owner = await lstat(directory);
  if (uid === undefined || !owner.isDirectory() || owner.uid !== uid || owner.mode & 0o077) throw new Error("目录不可用");
  const file = await open(join(directory, "endpoint.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== uid || info.mode & 0o077 || info.size > 512) throw new Error("地址不可用");
    return descriptor.parse(JSON.parse(await file.readFile("utf8"))).path;
  } finally {
    await file.close();
  }
}
