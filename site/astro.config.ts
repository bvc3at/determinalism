import starlight from "@astrojs/starlight";
import { ExpressiveCodeTheme } from "@astrojs/starlight/expressive-code";
import { defineConfig } from "astro/config";
import starlightLlmsTxt from "starlight-llms-txt";
import { codeTheme } from "./src/lib/code-theme.ts";
import { REPOSITORY } from "./src/lib/docs.ts";

const site = "https://bvc3at.github.io";
const base = "/determinalism";
const description =
  "Run the real Codex or Claude Code against a model that you script, and test what depends on them.";

export default defineConfig({
  site,
  base,
  devToolbar: { enabled: false },
  // The development server may read the logo, which is outside of its directory, and nothing else there.
  vite: { server: { fs: { allow: [".", "../docs/assets"] } } },
  integrations: [
    starlight({
      title: "Determinalism",
      description,
      logo: {
        light: "../docs/assets/determinalism-light.svg",
        dark: "../docs/assets/determinalism-dark.svg",
        // Starlight adds the title for screen readers.
        alt: "",
        replacesTitle: true,
      },
      favicon: "/favicon.svg",
      social: [{ icon: "github", label: "GitHub", href: REPOSITORY }],
      head: [
        { tag: "meta", attrs: { property: "og:image", content: `${site}${base}/og.png` } },
        { tag: "meta", attrs: { name: "twitter:card", content: "summary_large_image" } },
      ],
      customCss: ["./src/styles/fonts.css", "./src/styles/tokens.css", "./src/styles/docs.css"],
      // Applies the features of Starlight, such as links on headings, to files outside `src/content`.
      markdown: { processedDirs: ["../docs"] },
      expressiveCode: {
        themes: [new ExpressiveCodeTheme(codeTheme)],
        defaultProps: { frame: "none" },
        styleOverrides: { borderRadius: "6px", borderColor: "transparent" },
      },
      plugins: [starlightLlmsTxt({ projectName: "Determinalism", description })],
      sidebar: [
        { label: "Start here", items: ["getting-started", "name"] },
        {
          label: "Write tests",
          items: ["scenarios", "runs", "terminal", "external", "checkpoints", "ci"],
        },
        { label: "Look up", items: ["cli", "isolation", "compatibility", "troubleshooting"] },
        {
          label: "Under the hood",
          items: [
            "architecture",
            {
              label: "Decisions",
              collapsed: true,
              items: [{ autogenerate: { directory: "decisions" } }],
            },
          ],
        },
        { label: "Releases", link: `${REPOSITORY}/releases` },
      ],
    }),
  ],
});
