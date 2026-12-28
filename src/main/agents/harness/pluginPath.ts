// 只解析 HCode 自带的桥接目录。Harness 进程无法直接读取 Electron 的 ASAR。
import { stat } from "node:fs/promises";
import { join } from "node:path";
import manifest from "../../../../plugins/hcode-harness/package.json";

/** 由主进程传入应用资源根目录。缺失或损坏时给出修复提示，不返回无法安装的路径。 */
export async function harnessPluginPath(resourceRoot: string): Promise<string> {
  const directory = join(resourceRoot, "plugins/hcode-harness");
  const missing = "HCode 随附的桥接插件不完整，请重新安装 HCode";
  for (const name of ["package.json", ...manifest.files]) {
    try {
      const file = await stat(join(directory, name));
      if (!file.isFile() || file.size === 0) throw new Error(missing);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") throw new Error(missing, { cause: error });
      throw error;
    }
  }
  return directory;
}
