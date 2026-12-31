// Checks that apply to every page of the built site.
import { globSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

const pages = globSync("**/index.html", { cwd: "dist" }).map((file) => file.replace(/index\.html$/, ""));

test("the build has the landing page and the documentation", () => {
  expect(pages).toContain("");
  expect(pages).toContain("getting-started/");
  expect(pages).toContain("decisions/");
  expect(pages).not.toContain("releasing/");
});

/** Problems that a visitor would not see, but that break the page or their privacy. */
function watch(page: Page, origin: string): string[] {
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text());
  });
  page.on("request", (request) => {
    const url = request.url();
    if (!url.startsWith(origin) && !/^(data|blob):/.test(url)) problems.push(`request to ${url}`);
  });
  return problems;
}

/**
 * Code blocks that scroll, but not with the keyboard. Expressive Code fixes them with a script that waits until
 * the page is idle, some time after the load event.
 */
function unreachableCode(page: Page): Promise<string[]> {
  return page
    .locator(".expressive-code pre:not([tabindex])")
    .evaluateAll((blocks) =>
      blocks
        .filter((block) => block.scrollWidth > block.clientWidth)
        .map((block) => block.textContent.slice(0, 60)),
    );
}

for (const path of pages) {
  test.describe(`/${path}`, () => {
    for (const colorScheme of ["light", "dark"] as const) {
      test(`is accessible in ${colorScheme} mode and loads nothing from other hosts`, async ({
        browser,
        baseURL,
      }) => {
        const context = await browser.newContext({
          colorScheme,
          reducedMotion: "reduce",
          baseURL: baseURL!,
        });
        const page = await context.newPage();
        const problems = watch(page, new URL(baseURL!).origin);
        await page.goto(path);
        await expect(page.locator("html")).toHaveAttribute("data-theme", colorScheme);
        await expect(page.locator("h1")).toHaveCount(1);
        await expect.poll(() => unreachableCode(page)).toEqual([]);

        // The search button of Starlight shows the shortcut "Ctrl K", which is not part of its name.
        // Its code blocks are regions without a name when they scroll.
        const axe = new AxeBuilder({ page }).disableRules([
          "label-content-name-mismatch",
          "landmark-unique",
        ]);
        const { violations } = await axe.analyze();
        expect(
          violations.map(({ id, nodes }) => `${id}: ${nodes.map(({ target }) => target).join(", ")}`),
        ).toEqual([]);
        expect(problems).toEqual([]);
        await context.close();
      });
    }

    test("fits on a phone", async ({ page }) => {
      await page.setViewportSize({ width: 360, height: 740 });
      await page.goto(path);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBe(0);
    });

    test("has no dead links to this site", async ({ page, request, baseURL }) => {
      await page.goto(path);
      const links = await page
        .locator("a[href]")
        .evaluateAll((all) => all.map((link) => (link as HTMLAnchorElement).href));
      const own = [...new Set(links)]
        .map((link) => new URL(link))
        .filter(({ origin }) => origin === new URL(baseURL!).origin);
      expect(own.length).toBeGreaterThan(0);
      for (const { href, hash } of own) {
        const response = await request.get(href);
        expect(response.status(), href).toBe(200);
        if (hash)
          expect(await response.text(), href).toContain(`id="${decodeURIComponent(hash.slice(1))}"`);
      }
    });
  });
}
