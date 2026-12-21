import { describe, expect, it } from "vitest";
import {
  formatCompactDirectoryPath,
  resolveFilePreviewWrapLongLines,
} from "../filePreviewPresentation";

describe("文件预览竖屏适配策略", () => {
  it("手机竖屏默认开启自动换行，即使全局设置关闭换行", () => {
    expect(
      resolveFilePreviewWrapLongLines({
        userOverride: null,
        defaultWrap: false,
        portraitNarrow: true,
      }),
    ).toBe(true);
  });

  it("桌面端或横屏未覆盖时沿用全局设置", () => {
    expect(
      resolveFilePreviewWrapLongLines({
        userOverride: null,
        defaultWrap: false,
        portraitNarrow: false,
      }),
    ).toBe(false);
    expect(
      resolveFilePreviewWrapLongLines({
        userOverride: null,
        defaultWrap: true,
        portraitNarrow: false,
      }),
    ).toBe(true);
  });

  it("用户手动切换后优先尊重当前方向的选择", () => {
    expect(
      resolveFilePreviewWrapLongLines({
        userOverride: false,
        defaultWrap: false,
        portraitNarrow: true,
      }),
    ).toBe(false);
    expect(
      resolveFilePreviewWrapLongLines({
        userOverride: true,
        defaultWrap: false,
        portraitNarrow: false,
      }),
    ).toBe(true);
  });

  it("窄屏目录副标题压缩工作区与外部路径且不丢失层级", () => {
    expect(
      formatCompactDirectoryPath({
        rootLabel: "Tools",
        parents: ["Hcode", "scripts"],
      }),
    ).toBe("Tools/Hcode/scripts");
    expect(
      formatCompactDirectoryPath({
        rootLabel: "Hcode",
        parents: [],
      }),
    ).toBe("Hcode");
    expect(
      formatCompactDirectoryPath({
        rootLabel: "/",
        parents: ["Users", "demo", "docs"],
      }),
    ).toBe("/Users/demo/docs");
    expect(
      formatCompactDirectoryPath({
        rootLabel: "/",
        parents: [],
      }),
    ).toBe("/");
  });
});
