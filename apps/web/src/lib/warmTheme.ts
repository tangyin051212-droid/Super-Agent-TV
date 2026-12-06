export const warmThemeConfig = {
  codeThemeId: "absolutely",
  theme: {
    accent: "#da7756",
    contrast: 60,
    fonts: {
      code: "SF Mono",
      ui: "思源宋体 VF",
    },
    ink: "#1d1b16",
    opaqueWindows: true,
    semanticColors: {
      diffAdded: "#00c853",
      diffRemoved: "#ff5f38",
      skill: "#cc7d5e",
    },
    surface: "#f5f3ee",
  },
  variant: "light",
} as const;

export const warmUiFontFamily = `"${warmThemeConfig.theme.fonts.ui}", "Source Han Serif SC", "Noto Serif SC", "Songti SC", "STSong", Georgia, serif`;
export const warmCodeFontFamily = `"${warmThemeConfig.theme.fonts.code}", "SFMono-Regular", ui-monospace, "Cascadia Mono", Consolas, Menlo, Monaco, monospace`;
