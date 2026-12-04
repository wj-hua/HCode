import { getSharedHighlighter } from "@pierre/diffs";
import type { ThemedToken } from "shiki";
import { expect, it } from "vitest";
import { inferCodeLanguage } from "../codeViewer";
import { VSCODE_FILE_THEMES } from "../codePreviewPreferences";
import { DIFFS_PREFERRED_HIGHLIGHTER } from "../diffsHighlighterEngine";
import { highlightCode, type TokenizedCode } from "../shikiHighlighter";

const source = [
  "// struct NewsCard",
  "@Component",
  "export struct NewsCard {",
  '  @State title: string = "struct NewsCard";',
  "  build() { Text(this.title) }",
  "}",
].join("\n");

/** 按源码中的字符位置取色，允许两个渲染器合并相邻的同色 token。 */
function colorAt(tokens: ThemedToken[][], offset: number) {
  const token = tokens.flat().find(token => offset >= token.offset && offset < token.offset + token.content.length);
  expect(token?.color).toBeTruthy();
  return token!.color;
}

it.each(Object.values(VSCODE_FILE_THEMES))("源码和差异预览在 %s 下区分 ArkTS 组件、类型和文本", async (theme) => {
  const language = inferCodeLanguage("NewsCard.ets", source);
  const highlighter = await getSharedHighlighter({ langs: [language], themes: [theme], preferredHighlighter: DIFFS_PREFERRED_HIGHLIGHTER });
  const file = highlighter.codeToTokens(source, { lang: language, theme });
  const diff = await new Promise<TokenizedCode>(resolve => {
    const cached = highlightCode(source, language, theme, resolve);
    if (cached) resolve(cached);
  });

  for (const { tokens } of [file, diff]) {
    expect(tokens.map(line => line.map(token => token.content).join("")).join("\n")).toBe(source);
    const declaration = source.indexOf("struct NewsCard {");
    const keyword = colorAt(tokens, declaration);
    expect(keyword).not.toBe(colorAt(tokens, declaration + "struct ".length));
    expect(keyword).not.toBe(colorAt(tokens, source.indexOf("// struct") + 3));
    expect(keyword).not.toBe(colorAt(tokens, source.indexOf('"struct') + 1));
    expect(colorAt(tokens, source.indexOf("State"))).not.toBe(colorAt(tokens, source.indexOf('"struct')));
  }
});
