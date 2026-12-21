/**
 * 文件预览面板的展示策略纯函数。
 * 职责：根据视口方向与用户手动切换决定自动换行状态，并生成窄屏下可读的紧凑目录路径。
 */

export interface FilePreviewWrapOptions {
  /** 用户在当前面板/方向下显式切换的值；null 表示遵循默认策略。 */
  userOverride: boolean | null;
  /** 全局代码预览设置中的自动换行默认值。 */
  defaultWrap: boolean;
  /** 是否处于手机竖屏等窄屏远程预览模式。 */
  portraitNarrow: boolean;
}

/**
 * 解析当前文件预览是否启用自动换行。
 * 竖屏窄屏默认开启自动换行，避免逐行右滑；用户手动切换后在当前方向优先尊重用户选择。
 */
export function resolveFilePreviewWrapLongLines({
  userOverride,
  defaultWrap,
  portraitNarrow,
}: FilePreviewWrapOptions): boolean {
  if (userOverride !== null) return userOverride;
  return portraitNarrow ? true : defaultWrap;
}

export interface CompactDirectoryPathInput {
  rootLabel: string;
  parents: readonly string[];
}

/**
 * 将面包屑父目录格式化为窄屏副标题，避免多级目录被挤压成单字母省略号。
 */
export function formatCompactDirectoryPath({
  rootLabel,
  parents,
}: CompactDirectoryPathInput): string {
  if (rootLabel === "/") {
    return parents.length > 0 ? `/${parents.join("/")}` : "/";
  }
  return parents.length > 0 ? `${rootLabel}/${parents.join("/")}` : rootLabel;
}
