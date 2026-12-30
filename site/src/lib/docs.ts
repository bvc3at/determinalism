import { glob, readFile } from "node:fs/promises";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import type { Loader } from "astro/loaders";

export const REPOSITORY = "https://github.com/bvc3at/determinalism";
/** Pages for people who work on GitHub. Links to them go there. */
const ONLY_ON_GITHUB = new Set(["README.md", "CHANGELOG.md", "releasing.md"]);

/** `runs.md` is the page `runs`, and `decisions/README.md` is the page `decisions`. */
function pageOf(file: string): string {
  return file.replace(/(\/README)?\.md$/, "");
}

/**
 * Loads `docs/` of the repository, which is also read on GitHub. There the title is the first heading, and
 * links are paths of files. Starlight needs a title in the frontmatter and links to pages.
 */
export function repositoryDocs(): Loader {
  return {
    name: "repository-docs",
    load: async ({ config, store, parseData, renderMarkdown, generateDigest, watcher }) => {
      const directory = new URL("../docs/", config.root);
      const root = fileURLToPath(directory);

      async function sync(file: string): Promise<void> {
        const fileURL = new URL(file, directory);
        const source = await readFile(fileURL, "utf8");
        const { title, body } = adapt(source, file, config.base);
        const id = pageOf(file);
        const filePath = `../docs/${file}`;
        const data = await parseData({
          id,
          data: { title, editUrl: `${REPOSITORY}/edit/main/docs/${file}` },
          filePath,
        });
        const rendered = await renderMarkdown(body, { fileURL });
        store.set({
          id,
          data,
          body,
          filePath,
          digest: generateDigest(source),
          rendered,
          ...(rendered.metadata?.imagePaths && {
            assetImports: rendered.metadata.imagePaths as string[],
          }),
        });
      }

      store.clear();
      for await (const file of glob("**/*.md", { cwd: root })) {
        if (!ONLY_ON_GITHUB.has(file)) await sync(file);
      }
      watcher?.add(root);
      watcher?.on("change", (path) => {
        const file = posix.relative(root, path);
        if (file.endsWith(".md") && !file.startsWith("..") && !ONLY_ON_GITHUB.has(file)) void sync(file);
      });
    },
  };
}

function adapt(source: string, file: string, base: string): { title: string; body: string } {
  const [, title, rest] = /^# (.+)\n([\s\S]*)$/.exec(source) ?? [];
  if (title === undefined || rest === undefined)
    throw new Error(`docs/${file} must start with a heading.`);
  const body = rest
    // The odd parts are blocks of code, which stay as they are.
    .split(/(^ *```[\s\S]*?^ *```$)/m)
    .map((part, index) => (index % 2 === 1 ? part : rewriteLinks(part, file, base)))
    .join("");
  return { title, body };
}

function rewriteLinks(text: string, file: string, base: string): string {
  return text.replace(
    /(?<!!)(\[[^\]]*\])\((?![a-z]+:|#)([^)#\s]+)(#[^)\s]*)?\)/g,
    (_, label, path, hash = "") => {
      const target = posix.join("docs", posix.dirname(file), path);
      const page = target.startsWith("docs/") ? target.slice("docs/".length) : undefined;
      return page?.endsWith(".md") && !ONLY_ON_GITHUB.has(page)
        ? `${label}(${posix.join(base, pageOf(page))}/${hash})`
        : `${label}(${REPOSITORY}/blob/main/${target}${hash})`;
    },
  );
}
