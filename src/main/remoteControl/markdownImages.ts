// 只识别正文图片链接；代码围栏保持原文，文件读取受真实路径、图片类型和大小约束。
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { extname, isAbsolute, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { linkedArtifactRoot } from "./linkedWorktree.js";
import { RemoteReferenceNotFound } from "./signedReference.js";

import { IMAGE_TYPES, localImagePath } from "../markdownImageLinks.js";
export { IMAGE_TYPES, mapMarkdownImages } from "../markdownImageLinks.js";

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/** 允许会话项目和系统临时产物中的图片；realpath 防止符号链接借用目录白名单。 */
export async function readMarkdownImage(source: string, projectPath?: string) {
  if (!localImagePath(source)) throw new RemoteReferenceNotFound();
  const decoded = source.startsWith("file:") ? fileURLToPath(source) : decodeURIComponent(source);
  const path = decoded.startsWith("~/") ? resolve(homedir(), decoded.slice(2)) : isAbsolute(decoded) ? decoded : projectPath ? resolve(projectPath, decoded) : undefined;
  if (!path) throw new RemoteReferenceNotFound();
  try {
    const file = await realpath(path);
    const roots = await Promise.all([...new Set([tmpdir(), "/tmp", ...(projectPath ? [projectPath] : [])])].map(async root => {
      try { return await realpath(root); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    }));
    const inProject = roots.some(root => root !== undefined && file.startsWith(root + sep));
    if (!inProject && (extname(file).toLowerCase() !== extname(path).toLowerCase() ||
        !projectPath || !await linkedArtifactRoot(projectPath, path, file))) {
      throw new RemoteReferenceNotFound("图片不在当前项目、关联工作树或临时目录");
    }
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_IMAGE_BYTES) throw new RemoteReferenceNotFound("图片过大或不是普通文件");
    const body = await readFile(file);
    if (body.length > MAX_IMAGE_BYTES) throw new RemoteReferenceNotFound("图片超过 20 MiB");
    return { body, type: IMAGE_TYPES[extname(path).toLowerCase()]!, fileBacked: true };
  } catch (error) {
    if (["ENOENT", "EACCES", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw new RemoteReferenceNotFound("图片不存在或不可读取");
    throw error;
  }
}
