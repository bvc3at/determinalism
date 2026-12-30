/** Code looks like the screen of Alan in both color modes, so there is one theme. */
export const codeTheme = {
  name: "alan",
  type: "dark" as const,
  colors: { "editor.background": "#061124", "editor.foreground": "#f9fafe" },
  tokenColors: [
    { settings: { foreground: "#f9fafe" } },
    { scope: ["comment", "punctuation.definition.comment"], settings: { foreground: "#8fa3b5" } },
    { scope: ["string", "punctuation.definition.string"], settings: { foreground: "#2af2a8" } },
    {
      scope: [
        "keyword",
        "storage",
        "keyword.operator.expression",
        "constant.language",
        "variable.language",
      ],
      settings: { foreground: "#b5eddc" },
    },
    { scope: ["entity.name.function", "support.function"], settings: { foreground: "#ffe08a" } },
    { scope: ["constant.numeric", "constant.character.escape"], settings: { foreground: "#ffb49e" } },
    { scope: ["keyword.operator", "punctuation", "meta.brace"], settings: { foreground: "#c3cfda" } },
  ],
};
