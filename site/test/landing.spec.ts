import { expect, test } from "@playwright/test";

test("each scene shows its code, its recording and its verdict", async ({ page }) => {
  await page.goto("");
  const scenes = page.getByRole("tablist", { name: "Scenes" });
  const pass = page.getByRole("tabpanel", { name: "Al gets his cue" });
  await expect(pass.getByText("Test passed")).toHaveCount(2);
  await expect(pass.getByText("Test passed").first()).toBeVisible();

  await scenes.getByRole("tab", { name: "Al hears the wrong answer" }).click();
  const wrong = page.getByRole("tabpanel", { name: "Al hears the wrong answer" });
  await expect(pass).toBeHidden();
  await expect(wrong).toContainText('{ expect: "New moon" }');
  await expect(wrong.getByText("unexpected-result").first()).toBeVisible();

  await scenes.getByRole("tab", { selected: true }).press("ArrowRight");
  await expect(page.getByRole("tabpanel", { name: "You say no" })).toContainText(
    "await terminal.deny();",
  );
});

test("the choice of the agent applies to every scene", async ({ page }) => {
  await page.goto("");
  const pass = page.getByRole("tabpanel", { name: "Al gets his cue" });
  const claude = pass.getByRole("region", { name: "played by Claude Code" });
  const codex = pass.getByRole("region", { name: "played by Codex" });
  await expect(claude).toBeVisible();
  await expect(codex).toBeHidden();

  await pass.getByText("Codex", { exact: true }).click();
  await expect(claude).toBeHidden();
  // The player replaces the text of the last screen.
  await codex.scrollIntoViewIfNeeded();
  await expect(codex.locator(".ap-player")).toBeVisible();

  await page.getByRole("tab", { name: "You say no" }).click();
  const deny = page.getByRole("tabpanel", { name: "You say no" });
  await expect(deny.getByRole("radio", { name: "Codex" })).toBeChecked();
  await expect(deny.getByRole("region", { name: "played by Codex" })).toBeVisible();
});

test("the result appears when the recording reaches it", async ({ page }) => {
  await page.goto("");
  for (const [scene, result] of [
    ["Al gets his cue", "Test passed"],
    ["Al hears the wrong answer", "Test failed"],
    ["You say no", "Test failed"],
  ] as const) {
    await page.getByRole("tab", { name: scene }).click();
    const panel = page.getByRole("tabpanel", { name: scene });
    await expect(panel.getByText("Test running…").first()).toBeVisible();
    await expect(panel.getByText(result).first()).toBeHidden();
    await expect(panel.getByText(result).first()).toBeVisible({ timeout: 15_000 });
    await expect(panel.getByText("Test running…").first()).toBeHidden();
  }
});

test("without motion, the last screen and the result are there from the start", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("");
  const pass = page.getByRole("tabpanel", { name: "Al gets his cue" });
  await expect(pass.getByText("Test passed").first()).toBeVisible();
  await expect(pass.getByRole("region", { name: "played by Claude Code" })).toContainText(
    "The moon is on file.",
  );
});

test("without JavaScript, all scenes and examples are visible", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, baseURL: baseURL! });
  const page = await context.newPage();
  await page.goto("");
  for (const text of [
    "Test passed",
    "New moon",
    "await terminal.deny();",
    "listCommands",
    "tmux new-session",
  ]) {
    await expect(page.getByText(text).first()).toBeVisible();
  }
  await expect(page.getByRole("region", { name: "played by Codex" })).toHaveCount(3);
  await context.close();
});

test("the documentation keeps the color mode of the landing page", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("");
  await page.getByRole("button", { name: "Switch between light and dark" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.getByRole("link", { name: "Write your first test" }).first().click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Getting started");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
});

test("the documentation can be searched", async ({ page }) => {
  await page.goto("getting-started/");
  await page.getByRole("button", { name: "Search" }).click();
  await page
    .getByRole("searchbox")
    .or(page.getByRole("textbox", { name: "Search" }))
    .first()
    .fill("bubblewrap");
  await expect(page.getByRole("link", { name: "Troubleshooting" }).last()).toBeVisible();
});

test("links to files of the repository lead to GitHub", async ({ page }) => {
  await page.goto("runs/");
  await expect(page.getByRole("main").getByRole("link", { name: "parser test" })).toHaveAttribute(
    "href",
    "https://github.com/bvc3at/determinalism/blob/main/examples/transcript-parser.test.ts",
  );
});

test("agents can read the documentation as text", async ({ request }) => {
  const response = await request.get("llms-full.txt");
  expect(response.status()).toBe(200);
  expect(await response.text()).toContain("unexpected-result");
});
