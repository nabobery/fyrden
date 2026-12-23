// Firefox and WebKit against both Workers; Chromium runs the rest of the suite. Needs
// `pnpm --filter @fyrden/web build` first (turbo does it).
import type { Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BLOB_PATH, OWNER, pushAtlas, REPO } from "./gallery-fixture.js";
import {
  accessibleInEveryTheme,
  type BrowserName,
  carryFailures,
  consoleDrained,
  FILE_VIEW_SETTLED_MS,
  see,
  startWebStack,
  violations,
  visit,
  type WebStack,
} from "./web-stack.js";

const R = `/${OWNER}/${REPO}`;
const WIDTHS = [1440, 390] as const;

function scrollWidth(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      (globalThis as unknown as { document: { documentElement: { scrollWidth: number } } }).document
        .documentElement.scrollWidth,
  );
}

async function repoHome(page: Page, stack: WebStack): Promise<void> {
  await visit(page, `${stack.origin}${R}`);
  await see(page.locator(".markdown pre > code span").first()).toBeAttached();
}

for (const engine of ["firefox", "webkit"] as const satisfies readonly BrowserName[])
  describe(`the web UI in ${engine}`, () => {
    let stack: WebStack;
    let page: Page;
    let pull = 0;

    beforeAll(async () => {
      stack = await startWebStack(OWNER, { browser: engine });
      page = stack.page;
      ({
        open: { number: pull },
      } = await pushAtlas(stack));
    }, 240_000);

    afterAll(async () => {
      await stack?.stop();
    });

    it("signs in to the signed-in home", async () => {
      expect(stack.browser).toBe(engine);
      await visit(page, `${stack.origin}/`);
      await page.locator("header.site .account-menu > summary").click();
      await see(page.getByRole("button", { name: "Sign out" })).toBeVisible();
    });

    it("draws a repository, a file and a pull request within 1440 and 390 pixels", {
      timeout: 300_000,
    }, async () => {
      let failed = false;
      try {
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: 900 });
          await repoHome(page, stack);
          await see(page.getByRole("heading", { name: "Atlas", exact: true })).toBeVisible();
          expect(await scrollWidth(page), `repository home at ${width}px`).toBe(width);

          await visit(page, `${stack.origin}${R}/blob/main/${BLOB_PATH}`);
          await see(page.locator('.file-view[data-drawn="file"]')).toBeVisible({
            timeout: FILE_VIEW_SETTLED_MS,
          });
          expect(await scrollWidth(page), `file at ${width}px`).toBe(width);

          await visit(page, `${stack.origin}${R}/pull/${pull}`);
          await see(page.getByRole("heading", { name: /Add a disk cache/ })).toBeVisible();
          await see(page.locator(".markdown-source")).toHaveCount(0);
          expect(await scrollWidth(page), `pull request at ${width}px`).toBe(width);

          await visit(page, `${stack.origin}${R}/pull/${pull}/files`);
          await see(
            page
              .locator('[data-highlighter]:not([data-drawn="text"])')
              .filter({ has: page.locator('diffs-container [style*="--diffs-token-light"]') }),
          ).toHaveCount(2, { timeout: FILE_VIEW_SETTLED_MS });
          await see(page.getByText("Drawing changes…")).toHaveCount(0);
          expect(await scrollWidth(page), `pull request files at ${width}px`).toBe(width);
        }
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        await page.setViewportSize({ width: 1280, height: 720 }).catch((error: unknown) => {
          if (!failed) throw error;
        });
      }
    });

    it("picks each theme with the account menu's buttons", async () => {
      await repoHome(page, stack);
      const menu = page.locator("header.site details.account-menu");
      await menu.locator("summary").click();
      await see(menu).toHaveAttribute("open", "");
      for (const [name, theme] of [
        ["Dark", "dark"],
        ["Light", "light"],
        ["System", null],
      ] as const) {
        const posted = page.waitForEvent("request", {
          predicate: (request) =>
            request.method() === "POST" &&
            new URL(request.url()).pathname === "/appearance" &&
            new URLSearchParams(request.postData() ?? "").get("mode") === (theme ?? "system"),
        });
        posted.catch(() => undefined);
        const button = menu.getByRole("button", { name, exact: true });
        await button.click();
        await (await posted).response().catch(() => null);
        await see(button).toHaveAttribute("aria-pressed", "true");
        const root = page.locator("html");
        if (theme === null) await see(root).not.toHaveAttribute("data-theme");
        else await see(root).toHaveAttribute("data-theme", theme);
      }
      await menu.locator("summary").click();
      await see(menu).not.toHaveAttribute("open");
    });

    it("keeps each theme picked in the header", { timeout: 300_000 }, async () => {
      await repoHome(page, stack);
      await accessibleInEveryTheme(page, `repository home in ${engine}`);
    });

    it("honours forced colours", async () => {
      await page.emulateMedia({ forcedColors: "active" });
      try {
        await repoHome(page, stack);
        expect(
          await page.evaluate(
            () =>
              (
                globalThis as unknown as { matchMedia(query: string): { matches: boolean } }
              ).matchMedia("(forced-colors: active)").matches,
          ),
        ).toBe(true);
        expect(await scrollWidth(page)).toBe(page.viewportSize()?.width);
        expect(await violations(page)).toEqual([]);
      } finally {
        await page.emulateMedia({ forcedColors: "none" });
      }
    });

    it("draws a search", async () => {
      await visit(page, `${stack.origin}/search?q=cache`);
      await see(page.getByRole("heading", { level: 1, name: "Search" })).toBeVisible();
    });

    it("opens the command palette by its button and its key, closing on Escape and outside it", async () => {
      await repoHome(page, stack);
      const palette = page.getByRole("dialog", { name: "Go to a page" });
      await page.getByRole("button", { name: "Go to a page" }).click();
      await see(palette.getByRole("combobox", { name: "Page or search" })).toBeFocused();
      await page.keyboard.press("Escape");
      await see(palette).toHaveCount(0);
      await page.keyboard.press("ControlOrMeta+k");
      await see(palette).toBeVisible();
      await page.mouse.click(4, (page.viewportSize()?.height ?? 600) - 4);
      await see(palette).toHaveCount(0);
      await page.keyboard.press("ControlOrMeta+k");
      await page.keyboard.type("branches");
      await page.keyboard.press("Enter");
      await see(page).toHaveURL(`${stack.origin}${R}/branches`);
      await see(page.getByRole("list", { name: "Branches", exact: true })).toBeVisible();
    });

    it("opens the ref switcher with w and the file finder with t", async () => {
      await repoHome(page, stack);
      await page.keyboard.press("w");
      await see(page.locator(".ref-switcher")).toHaveAttribute("open", "");
      await see(page.getByRole("searchbox", { name: "Find a branch or tag" })).toBeFocused();
      await page.keyboard.press("Escape");
      await see(page.locator(".ref-switcher")).not.toHaveAttribute("open");
      await page.keyboard.press("t");
      await see(page.getByRole("dialog", { name: "Go to file" })).toBeVisible();
      await page.keyboard.press("Escape");
    });

    it("threw nothing and was refused nothing", async () => {
      await consoleDrained(page);
      expect(stack.errors).toEqual([]);
      expect(carryFailures(page.context())).toEqual([]);
      expect(stack.refused).toEqual([]);
    });
  });
