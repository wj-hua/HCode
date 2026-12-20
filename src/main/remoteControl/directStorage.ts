// HCode 主机单文件授权及落盘。仅已校验完毕的上传可以进入原有附件目录，下载固定到同一个项目文件版本。
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, mkdir, open, stat, statfs, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DIRECT_BLOCK, DIRECT_LIMIT, packBlock, unpackBlock, receiveBlocks, sendBlocks, type DirectPipe } from "../../shared/directTransfer.js";
import { projectFile } from "./filePreview.js";

export type Target = {
  id: string; project: string; name: string; size: number; path: string;
  destination?: string; version?: string; offset: number; complete: boolean;
};

function checkSize(size: unknown): asserts size is number {
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > DIRECT_LIMIT) {
    throw new Error("单个文件最大支持 8 GiB");
  }
}

function version(info: { dev: number; ino: number; mtimeMs: number; ctimeMs: number; size: number }) {
  return [info.dev, info.ino, info.mtimeMs, info.ctimeMs, info.size].join("/");
}

/** 仅准备阶段解析路径，后续协商和取消只接受主机签发的随机 ID。 */
export async function prepareTarget(body: Record<string, unknown>, project: string, attachments: string): Promise<Target> {
  const base = { id: randomUUID(), project, offset: 0, complete: false };
  if (body.direction === "download") {
    const path = await projectFile(body.path, [project]);
    if (!path) throw new Error("项目文件不存在或不在授权范围");
    const info = await stat(path);
    if (!info.isFile()) throw new Error("只能下载单个普通文件");
    checkSize(info.size);
    return { ...base, name: basename(path), size: info.size, path, version: version(info) };
  }
  const { size, name } = body;
  if (body.direction !== "upload" || typeof name !== "string" || !name || name === "." || name === ".." ||
      /[\\/\x00-\x1f]/.test(name) || Buffer.byteLength(name) > 210) throw new Error("上传文件名无效");
  checkSize(size);
  const partial = join(dirname(attachments), "direct-partial");
  await mkdir(partial, { recursive: true, mode: 0o700 });
  const space = await statfs(partial);
  if (space.bavail * space.bsize < size) throw new Error("Mac 可用空间不足");
  const path = join(partial, base.id);
  const file = await open(path, "wx", 0o600);
  await file.close();
  return { ...base, name, size, path, destination: join(attachments, base.id + "-" + name) };
}

/** 仅清理自己创建的中间文件，绝不删除下载源或已交付的附件。 */
export async function discardPartial(target: Target) {
  if (!target.destination || target.complete) return;
  try { await unlink(target.path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

async function readVersion(file: FileHandle, target: Target) {
  const info = await file.stat();
  if (!info.isFile() || version(info) !== target.version) throw new Error("原文件已变化，请重新下载");
}

/** 两条通道共用读写与发布边界。未校验完成的分块不能被附件接口看见。 */
async function withFile<Result>(target: Target, run: (file: FileHandle) => Promise<Result>) {
  const file = await open(target.path, constants.O_NOFOLLOW | constants.O_NONBLOCK |
    (target.destination ? constants.O_WRONLY : constants.O_RDONLY));
  try {
    if (!target.destination) await readVersion(file, target);
    const result = await run(file);
    if (!target.destination) await readVersion(file, target);
    return result;
  } finally { await file.close(); }
}

async function readPart(file: FileHandle, offset: number, length: number) {
  const bytes = new Uint8Array(length);
  const result = await file.read(bytes, 0, length, offset);
  if (result.bytesRead !== length) throw new Error("原文件已变化，请重新下载");
  return bytes;
}

async function writePart(file: FileHandle, target: Target, offset: number, bytes: Uint8Array) {
  if (offset !== target.offset) throw new Error("上传断点不匹配");
  const result = await file.write(bytes, 0, bytes.length, offset);
  if (result.bytesWritten !== bytes.length) throw new Error("附件写入不完整");
  target.offset = offset + bytes.length;
}

async function publish(file: FileHandle, target: Target, authorize: () => void) {
  if (!target.destination || target.offset !== target.size) throw new Error("附件尚未完整接收");
  await file.truncate(target.size);
  await file.sync();
  await mkdir(dirname(target.destination), { recursive: true });
  authorize();
  await link(target.path, target.destination);
  target.complete = true;
  await unlink(target.path);
}

/** 直连复用文件句柄，跨通道续传仍以接收方已写入的最后一块为准。 */
export async function transferTarget(target: Target, pipe: DirectPipe, offset: number, authorize: () => void) {
  await withFile(target, async file => {
    if (!target.destination) {
      await sendBlocks(pipe, target.size, offset, async (start, length) => {
        authorize();
        return readPart(file, start, length);
      }, () => {});
      return;
    }
    await receiveBlocks(pipe, target.size, target.offset, async (start, bytes) => {
      authorize();
      await writePart(file, target, start, bytes);
    });
    await publish(file, target, authorize);
  });
}

/** 中继一次最多交换一块。每次请求重新校验源版本，提交最后一块时原子发布。 */
export async function relayTarget(target: Target, offset: number, data: Uint8Array<ArrayBuffer>, authorize: () => void) {
  const length = Math.min(DIRECT_BLOCK, target.size - offset);
  if (target.complete || (target.destination && target.offset !== offset)) throw new Error("上传断点不匹配");
  return withFile(target, async file => {
    if (!target.destination) {
      if (data.length) throw new Error("下载请求不接受文件正文");
      const packet = await packBlock(await readPart(file, offset, length));
      authorize();
      return packet;
    }
    const bytes = await unpackBlock(data, length);
    authorize();
    await writePart(file, target, offset, bytes);
    if (target.offset === target.size) await publish(file, target, authorize);
    return { offset: target.offset, path: target.complete ? target.destination : undefined };
  });
}
