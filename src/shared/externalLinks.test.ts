// 外部深链解析单测：覆盖 open-project、open-session、参数别名与非法输入。
import { expect, it } from "vitest";
import { parseExternalLink } from "./externalLinks.js";

it("解析 open-project 链接", () => {
  expect(parseExternalLink("hcode://open-project?path=%2Fwork%2FGTools")).toEqual({
    kind: "project",
    path: "/work/GTools",
  });
  expect(parseExternalLink("hcode://open-project")).toBeNull();
});

it("解析 open-session 链接并兼容 path / project 参数名", () => {
  expect(
    parseExternalLink("hcode://open-session?agent=codex&session=019f5f63-9770&path=%2Fwork%2FGTools&title=%E6%B5%8B%E8%AF%95"),
  ).toEqual({
    kind: "session",
    request: {
      agent: "codex",
      sessionId: "019f5f63-9770",
      projectPath: "/work/GTools",
      title: "测试",
    },
  });

  expect(parseExternalLink("hcode://open-session?agent=agy&session=abc-123&project=%2Fwork%2Fdemo")).toEqual({
    kind: "session",
    request: {
      agent: "agy",
      sessionId: "abc-123",
      projectPath: "/work/demo",
    },
  });

  expect(parseExternalLink("hcode://open-session?agent=claude&session=abc-123")).toEqual({
    kind: "session",
    request: {
      agent: "claude",
      sessionId: "abc-123",
    },
  });
});

it("忽略未知协议、未知主机名、未知 CLI 或缺失必填参数", () => {
  expect(parseExternalLink("https://open-session?agent=codex&session=1")).toBeNull();
  expect(parseExternalLink("hcode://unknown?path=/tmp")).toBeNull();
  expect(parseExternalLink("hcode://open-session?agent=toString&session=1")).toBeNull();
  expect(parseExternalLink("hcode://open-session?agent=codex")).toBeNull();
  expect(parseExternalLink("not a url")).toBeNull();
});
