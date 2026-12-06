// ACT: 当前 Markdown 使用 Web 语言集并内置暖暖外观的 absolutely 暖纸代码主题，避免携带完整语言集。
import {
  bundledLanguages,
  bundledThemes as baseBundledThemes,
  createBundledHighlighter,
  createSingletonShorthands,
  type ThemeRegistration,
} from "shiki/bundle/web";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import { warmThemeConfig } from "@/lib/warmTheme";

const absolutelyTheme: ThemeRegistration = {
  name: warmThemeConfig.codeThemeId,
  type: "light",
  bg: "#f0ece2",
  fg: warmThemeConfig.theme.ink,
  colors: {
    "editor.background": "#f0ece2",
    "editor.foreground": warmThemeConfig.theme.ink,
    "editorLineNumber.foreground": "#9a8f7c",
    "editor.selectionBackground": "#da775633",
  },
  tokenColors: [
    { scope: ["comment", "punctuation.definition.comment"], settings: { foreground: "#8a7f6d", fontStyle: "italic" } },
    { scope: ["keyword", "storage", "storage.type", "keyword.control", "keyword.operator.new"], settings: { foreground: "#c15836" } },
    { scope: ["keyword.operator", "punctuation"], settings: { foreground: "#6d6253" } },
    { scope: ["string", "string.quoted", "punctuation.definition.string"], settings: { foreground: "#2f7a4b" } },
    { scope: ["constant.numeric", "constant.language", "constant.character", "constant.other"], settings: { foreground: "#b66821" } },
    { scope: ["entity.name.function", "support.function", "meta.function-call"], settings: { foreground: "#9e492b" } },
    { scope: ["entity.name.type", "entity.name.class", "support.type", "support.class"], settings: { foreground: "#cc7d5e" } },
    { scope: ["entity.name.tag", "support.type.property-name.json"], settings: { foreground: "#b85432" } },
    { scope: ["entity.other.attribute-name", "variable.other.property", "meta.object-literal.key"], settings: { foreground: "#7e5536" } },
    { scope: ["variable", "variable.parameter"], settings: { foreground: warmThemeConfig.theme.ink } },
    { scope: ["markup.inserted", "punctuation.definition.inserted"], settings: { foreground: warmThemeConfig.theme.semanticColors.diffAdded } },
    { scope: ["markup.deleted", "punctuation.definition.deleted"], settings: { foreground: warmThemeConfig.theme.semanticColors.diffRemoved } },
    { scope: ["markup.heading", "entity.name.section"], settings: { foreground: "#c15836", fontStyle: "bold" } },
    { scope: ["markup.bold"], settings: { fontStyle: "bold" } },
    { scope: ["markup.italic"], settings: { fontStyle: "italic" } },
    { scope: ["invalid", "invalid.illegal"], settings: { foreground: warmThemeConfig.theme.semanticColors.diffRemoved } },
  ],
};

export * from "shiki/bundle/web";
export { createJavaScriptRegexEngine };

export const bundledThemes = {
  ...baseBundledThemes,
  absolutely: async () => ({ default: absolutelyTheme }),
};

export const createHighlighter = createBundledHighlighter({
  langs: bundledLanguages,
  themes: bundledThemes,
  engine: () => createJavaScriptRegexEngine(),
});

export const {
  codeToHtml,
  codeToHast,
  codeToTokensBase,
  codeToTokens,
  codeToTokensWithThemes,
  getSingletonHighlighter,
  getLastGrammarState,
} = createSingletonShorthands(createHighlighter);
