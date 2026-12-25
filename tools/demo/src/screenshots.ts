import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect } from "vitest";
import { settle } from "../../ci/e2e/gallery-drawn.js";
import type { Atlas } from "../../ci/e2e/gallery-fixture.js";
import { see, visit, type WebStack } from "../../ci/e2e/web-stack.js";
import { LIMITS, type Scheme, screenshotFile } from "./contract.js";
import { compressPng } from "./media.js";
import { SCREENS } from "./screens.js";

/**
 * The page's height from its top to just below the last element `until` selects (its main
 * content by default) that ends within `max`, and above the site's footer, so no row or line
 * is cut through. Read with the page scrolled to its top.
 */
const contentHeight = (page: Page, until: string, max: number) =>
  page.evaluate(
    ({ until, max }) => {
      type Box = { getBoundingClientRect(): { top: number; bottom: number } };
      const { document } = globalThis as unknown as {
        document: {
          querySelectorAll(s: string): ArrayLike<Box>;
          querySelector(s: string): Box | null;
          documentElement: { scrollHeight: number };
        };
      };
      const pad = 32;
      const boxes = Array.from(document.querySelectorAll(until), (e) => e.getBoundingClientRect());
      const last = boxes.findLastIndex((b) => b.bottom + pad <= max);
      const next = boxes[last + 1]?.top ?? Number.POSITIVE_INFINITY;
      const end = last >= 0 ? Math.min((boxes[last]?.bottom ?? 0) + pad, next) : max;
      const footer = document.querySelector("footer.site")?.getBoundingClientRect().top;
      return Math.ceil(
        Math.min(end, footer ?? Number.POSITIVE_INFINITY, document.documentElement.scrollHeight),
      );
    },
    { until, max },
  );

export async function captureScreens(stack: WebStack, atlas: Atlas, out: string): Promise<void> {
  for (const scheme of ["light", "dark"] as const satisfies readonly Scheme[]) {
    const options = {
      viewport: { width: LIMITS.screenshotCssWidth, height: 900 },
      deviceScaleFactor: LIMITS.screenshotScale,
      colorScheme: scheme,
    };
    const signedIn = await stack.open(options, stack.token);
    const signedOut = await stack.open(options);
    try {
      for (const screen of SCREENS) {
        const { page } = screen.signedIn ? signedIn : signedOut;
        const answer = await visit(page, `${stack.origin}${screen.path(atlas)}`);
        expect(answer?.status(), screen.name).toBe(200);
        await see(page).toHaveTitle(screen.title(atlas));
        await screen.drawn?.(page);
        await settle(page);
        await page.evaluate(() =>
          (globalThis as unknown as { scrollTo(x: number, y: number): void }).scrollTo(0, 0),
        );
        const height = await contentHeight(page, screen.until ?? "main", screen.maxHeight);
        const png = await page.screenshot({
          fullPage: true,
          clip: { x: 0, y: 0, width: LIMITS.screenshotCssWidth, height },
          animations: "disabled",
          caret: "hide",
        });
        await writeFile(join(out, screenshotFile(screen.name, scheme)), await compressPng(png));
      }
    } finally {
      await signedIn.close();
      await signedOut.close();
    }
  }
}
