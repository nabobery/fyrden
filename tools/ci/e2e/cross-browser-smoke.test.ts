// The web UI in Firefox and WebKit against both Workers: sign in, the signed-in home, a
// repository's home, a file drawn in syntax colours and a pull request's conversation and
// files, each within 1440 and 390 pixels; every theme picked in the header and forced colours
// with axe finding no WCAG 2.2 A or AA violation (`target-size` but on web-stack's
// `UNDERSIZED_TARGETS`). Nothing thrown, nothing refused under the
// Content Security Policy but `ZOD_EVAL_PROBE`. Chromium runs the rest of the suite. Needs
// `pnpm --filter @fyrden/web build` first (turbo does it).
import type { Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BLOB_PATH, OWNER, pushAtlas, REPO } from "./gallery-fixture.js";
import {
  accessibleInEveryTheme,
  type BrowserName,
  consoleDrained,
  FILE_VIEW_SETTLED_MS,
  see,
  startWebStack,
  violations,
  visit,
  type WebStack,
  ZOD_EVAL_PROBE,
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
    const errors: string[] = [];

    beforeAll(async () => {
      stack = await startWebStack(OWNER, { browser: engine });
      page = stack.page;
      page.on("pageerror", (error) =>
        errors.push(`${page.url()}: ${error.message}\n${error.stack ?? ""}`),
      );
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
      } finally {
        await page.setViewportSize({ width: 1280, height: 720 });
      }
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

    it("threw nothing and was refused nothing", async () => {
      await consoleDrained(page);
      expect(errors).toEqual([]);
      expect(stack.refused.filter((r) => !ZOD_EVAL_PROBE.test(r))).toEqual([]);
    });
  });
