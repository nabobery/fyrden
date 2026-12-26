// When a page of the seeded `ada/atlas` is drawn enough to capture: what the screenshot
// gallery and the README's screenshots (tools/demo) wait for.
import type { Locator, Page } from "@playwright/test";
import { REPO_DESCRIPTION } from "./gallery-fixture.js";
import { FILE_VIEW_SETTLED_MS, see } from "./web-stack.js";

const highlightedDiffs = (page: Page, within: Page | Locator = page) =>
  within
    .locator('[data-highlighter]:not([data-drawn="text"])')
    .filter({ has: page.locator('diffs-container [style*="--diffs-token-light"]') });

export const highlighted = (page: Page) =>
  see(page.locator(".markdown pre > code span").first()).toBeAttached();

/** The repository home: its README highlighted and its seeded description in the About box. */
export async function repoHomeDrawn(page: Page): Promise<void> {
  await see(page.getByText(REPO_DESCRIPTION, { exact: true })).toBeVisible();
  await highlighted(page);
}

export const stackShown = (page: Page) =>
  see(page.getByRole("navigation", { name: "Stack" })).toBeVisible();

/** Every file of the open pull request's two is highlighted, the page back at its top. */
export async function pullFilesDrawn(page: Page): Promise<void> {
  // Each file is drawn as it nears the viewport and let go far from it: brought into view in
  // turn, then the top, where only the first is sure to stay drawn.
  const files = page.locator("section.file");
  await see(files).toHaveCount(2);
  for (const file of await files.all()) {
    await file.scrollIntoViewIfNeeded();
    await see(highlightedDiffs(page, file)).toHaveCount(1, { timeout: FILE_VIEW_SETTLED_MS });
  }
  await page.evaluate(() =>
    (globalThis as unknown as { scrollTo(x: number, y: number): void }).scrollTo(0, 0),
  );
  await see(highlightedDiffs(page, files.first())).toHaveCount(1, {
    timeout: FILE_VIEW_SETTLED_MS,
  });
}

/** Nothing on the page is still drawing, its fonts are loaded and its finite animations ended. */
export async function settle(page: Page): Promise<void> {
  await see(page.locator('[data-drawn="waiting"]')).toHaveCount(0, {
    timeout: FILE_VIEW_SETTLED_MS,
  });
  await see(page.getByText("Drawing changes…")).toHaveCount(0, { timeout: FILE_VIEW_SETTLED_MS });
  await see(page.locator(".markdown-source")).toHaveCount(0);
  await page.evaluate(async () => {
    const { document } = globalThis as unknown as {
      document: {
        fonts: { ready: Promise<unknown> };
        getAnimations(): {
          playState: string;
          finished: Promise<unknown>;
          effect: { getComputedTiming(): { endTime: number } } | null;
        }[];
      };
    };
    await document.fonts.ready;
    await Promise.all(
      document
        .getAnimations()
        .filter(
          (animation) =>
            animation.playState === "running" &&
            Number.isFinite(animation.effect?.getComputedTiming().endTime),
        )
        .map((animation) => animation.finished.catch(() => undefined)),
    );
  });
}
