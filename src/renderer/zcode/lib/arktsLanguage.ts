/** ArkTS 文件和差异预览共用的 TextMate 语法。打开 .ets 时才加载 TypeScript 基础规则。 */
import type { DynamicImportLanguageRegistration, LanguageRegistration } from "shiki";
import { bundledLanguages } from "shiki/langs";

export const ARKTS_LANGUAGE = { id: "arkts", name: "ArkTS", extension: "ets" } as const;

const grammar: LanguageRegistration = {
  name: ARKTS_LANGUAGE.id,
  displayName: ARKTS_LANGUAGE.name,
  scopeName: "source.arkts",
  embeddedLangs: ["typescript"],
  repository: {},
  patterns: [
    {
      // ArkUI 的 struct 带有类式成员。沿用类型名、装饰器和方法体规则，保留字符串和注释各自的作用域。
      name: "meta.struct.arkts",
      begin: String.raw`(?<![.$\w])\b(?:(export)\s+)?(?:(default|declare)\s+)?(struct)\b(?=\s|/[*/]|$)`,
      beginCaptures: {
        1: { name: "keyword.control.export.arkts" },
        2: { name: "storage.modifier.arkts" },
        3: { name: "storage.type.struct.arkts" },
      },
      end: "(?<=})",
      patterns: [{ include: "source.ts#class-declaration-or-expression-patterns" }],
    },
    { include: "source.ts" },
  ],
};

/** 文件渲染器可在独立的高亮实例中运行，因此加载结果一并携带被引用的基础语法。 */
export const loadArktsGrammar: DynamicImportLanguageRegistration = async () => {
  const typescript = await bundledLanguages.typescript();
  return { default: [...typescript.default, grammar] };
};
