import { describe, expect, it } from "vitest";
import { inferCodeLanguage } from "../codeViewer";

describe("文件预览使用源码对应的语法", () => {
  it.each([
    ["Classes/JJRBNavigationManager.m", "objective-c"],
    ["Classes/PlaybackBridge.MM", "objective-cpp"],
    ["Sources/NewsFeed.swift", "swift"],
    ["entry/src/main/ets/pages/Index.ets", "arkts"],
    ["types/Library.d.ETS", "arkts"],
    ["src/model.ts", "typescript"],
    ["src/NewsFeed.kt", "kotlin"],
    ["src/NewsFeed.TSX", "tsx"],
    ["tools/build.sh", "bash"],
    ["icons/feed.svg", "xml"],
    ["Dockerfile", "dockerfile"],
    ["session.log", "log"],
  ])("%s 使用 %s", (path, expected) => {
    expect(inferCodeLanguage(path)).toBe(expected);
  });

  it("用头文件正文区分 Objective-C 声明和普通 C 声明", () => {
    expect(inferCodeLanguage("NewsFeed.h", "// 公开接口\n#import <Foundation/Foundation.h>")).toBe("objective-c");
    expect(inferCodeLanguage("NewsFeed.h", "@class NewsItem;")).toBe("objective-c");
    expect(inferCodeLanguage("NewsFeed.h", "@@ -0,0 +1 @@\n+@interface NewsFeed : NSObject")).toBe("objective-c");
    expect(inferCodeLanguage("NewsFeed.h", "// @class 仅为注释\nint read_feed(void);")).toBe("c");
    expect(inferCodeLanguage("NewsFeed.h")).toBe("c");
  });

  it("无匹配文件类型时保留脚本、补丁和普通文本的识别", () => {
    expect(inferCodeLanguage("tools/run", "#!/usr/bin/env python3\nprint('ok')")).toBe("python");
    expect(inferCodeLanguage(undefined, "@@ -1 +1 @@\n-before\n+after")).toBe("diff");
    expect(inferCodeLanguage("notes.unknown", "// 备忘")).toBe("text");
    expect(inferCodeLanguage("example.txt", "#!/bin/sh")).toBe("text");
  });
});
