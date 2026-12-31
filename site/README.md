# Website

The landing page and the documentation at <https://bvc3at.github.io/determinalism/>, built with
[Astro](https://astro.build) and [Starlight](https://starlight.astro.build). It has its own `package.json`,
because Astro needs a newer Node.js than the library.

| Command | Use |
| --- | --- |
| `just site` | Show the site while you write. Add `--host` to open it from another device |
| `just test-site` | Build the site and test it with a browser in Docker |
| `just record-demo` | Record the terminal scenes again. Needs `codex` and `claude` |

## Where the content comes from

- **Documentation.** `src/lib/docs.ts` loads the Markdown files of [`docs/`](../docs). They stay readable on
  GitHub: the title is the first heading, and links are paths of files. The loader turns links between pages
  into links of the site, and other links into links to GitHub.
- **Scenes.** [`record-demo.ts`](../dev/scripts/record-demo.ts) plays each scene with both agents and saves the
  recordings, the code and the issues in `src/demo/`. A marker in each recording says when the result was clear,
  and the page shows it at that moment. Nobody types a message of the landing page by hand. The
  script changes two things to keep the recordings short and free of private names: it cuts the start and the
  end of the agent, and it runs the agent in `~/dev/determinalism` of the temporary home directory. Where
  Claude Code shows the absolute path, the script replaces the home directory with `~`. It stops when it finds
  your user name, home directory or host name.
- **Examples.** The landing page shows the files of [`examples/`](../examples), and code from
  [`docs/external.md`](../docs/external.md).
- **Logo.** The icon and the preview image for links are made from [`docs/assets/`](../docs/assets).

## Dependencies

`overrides` in `package.json` gives SVGO, which comes with Astro, newer versions of `css-select` and `css-what`,
because the versions that it asks for have known vulnerabilities. Remove the entry when SVGO asks for
`css-what` 8.1 or later.

## Publishing

The [Site workflow](../.github/workflows/site.yml) publishes the site together with a release, so it always
describes the version on npm. To publish a correction earlier, start the workflow by hand.

It needs GitHub Pages with "GitHub Actions" as the source, in the settings of the repository. The
`github-pages` environment must allow tags that match `v*`, because a release runs from its tag.
