// A screenshot gallery of twelve key pages for people to look over, not a pixel diff: a
// seeded `ada/atlas` drawn at 1440, 390 and 320 pixels in light and dark, and some pages under
// forced colours. Every capture is settled first, then checked for horizontal overflow,
// refusals under the Content Security Policy, uncaught page errors and the WCAG 2.2 A and AA
// violations axe finds (`target-size` but on web-stack's `UNDERSIZED_TARGETS`); the run fails
// unless what it finds is exactly `KNOWN`. PNGs and INDEX.md go to FYRDEN_GALLERY_DIR (absolute,
// or relative to the repository root), best given fresh, or else to the stack's scratch
// directory, removed with it. Needs `pnpm --filter @fyrden/web build` first (turbo
// does it).
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { BrowserContextOptions, Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Atlas, BLOB_PATH, OWNER, REPO, SEARCH_TERM, seedAtlas } from "./gallery-fixture.js";
import {
  consoleDrained,
  FILE_VIEW_SETTLED_MS,
  see,
  settledFileView,
  startWebStack,
  violations,
  visit,
  type WebStack,
} from "./web-stack.js";

const VIEWPORTS = [
  { name: "desktop", options: { viewport: { width: 1440, height: 900 } } },
  {
    name: "phone",
    options: {
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      isMobile: false,
      hasTouch: true,
    },
  },
  {
    name: "narrow",
    options: { viewport: { width: 320, height: 800 }, isMobile: false, hasTouch: true },
  },
] as const satisfies readonly { name: string; options: BrowserContextOptions }[];
type Viewport = (typeof VIEWPORTS)[number]["name"];

const SCHEMES = ["light", "dark"] as const;
const FORCED_VIEWPORTS: readonly Viewport[] = ["desktop", "narrow"];
type Look = (typeof SCHEMES)[number] | "forced-colors";

interface Screen {
  readonly name: string;
  readonly path: (atlas: Atlas) => string;
  readonly signedIn: boolean;
  readonly forcedColors?: boolean;
  readonly drawn?: (page: Page) => Promise<void>;
}

const R = `/${OWNER}/${REPO}`;
const highlighted = (page: Page) =>
  see(page.locator(".markdown pre > code span").first()).toBeAttached();
const SCREENS: readonly Screen[] = [
  { name: "home-signed-out", path: () => "/", signedIn: false },
  { name: "home-signed-in", path: () => "/", signedIn: true },
  { name: "repo-home", path: () => R, signedIn: true, forcedColors: true, drawn: highlighted },
  {
    name: "blob",
    path: () => `${R}/blob/main/${BLOB_PATH}`,
    signedIn: true,
    drawn: (page) => see(settledFileView(page)).toBeVisible({ timeout: FILE_VIEW_SETTLED_MS }),
  },
  { name: "commits", path: () => `${R}/commits`, signedIn: true },
  { name: "pulls", path: () => `${R}/pulls`, signedIn: true },
  {
    name: "pull-conversation",
    path: (a) => `${R}/pull/${a.pulls.open}`,
    signedIn: true,
    forcedColors: true,
  },
  {
    name: "pull-files",
    path: (a) => `${R}/pull/${a.pulls.open}/files`,
    signedIn: true,
    drawn: (page) =>
      see(
        page
          .locator('[data-highlighter]:not([data-drawn="text"])')
          .filter({ has: page.locator('diffs-container [style*="--diffs-token-light"]') }),
      ).toHaveCount(2, { timeout: FILE_VIEW_SETTLED_MS }),
  },
  {
    name: "issue",
    path: (a) => `${R}/issues/${a.issue}`,
    signedIn: true,
    forcedColors: true,
    drawn: highlighted,
  },
  { name: "inbox", path: () => "/notifications", signedIn: true, forcedColors: true },
  {
    name: "search",
    path: () => `/search?q=${encodeURIComponent(`${SEARCH_TERM} repo:${OWNER}/${REPO}`)}`,
    signedIn: true,
  },
  { name: "agents", path: () => "/settings/agents", signedIn: true },
];

const SMALL: readonly Viewport[] = ["phone", "narrow"];

/**
 * What the gallery finds in `apps/web` and does not fail on, each entry to be removed with its
 * fix: the run fails on a finding not listed here and on a listed one it no longer finds.
 */
const KNOWN: readonly {
  readonly screens: readonly string[];
  readonly viewports?: readonly Viewport[];
  readonly looks?: readonly Look[];
  readonly finding: string;
}[] = [
  {
    screens: ["repo-home", "issue"],
    viewports: SMALL,
    finding: "axe: scrollable-region-focusable: pre",
  },
  {
    screens: ["blob"],
    viewports: SMALL,
    finding: 'axe: scrollable-region-focusable: diffs-container,code[data-code=""]',
  },
  {
    screens: ["pull-files"],
    viewports: SMALL,
    finding: "axe: scrollable-region-focusable: .markdown > pre",
  },
  {
    screens: ["inbox"],
    viewports: ["desktop"],
    looks: ["forced-colors"],
    finding: 'axe: color-contrast: button[value="system"], .identity-mark',
  },
];

const looksOf = (screen: Screen, viewport: Viewport): Look[] => [
  ...SCHEMES,
  ...(screen.forcedColors && FORCED_VIEWPORTS.includes(viewport) ? ["forced-colors" as const] : []),
];

const knownFindings = (): string[] =>
  KNOWN.flatMap((known) =>
    SCREENS.filter((s) => known.screens.includes(s.name)).flatMap((screen) =>
      VIEWPORTS.map((v) => v.name)
        .filter((v) => known.viewports?.includes(v) ?? true)
        .flatMap((viewport) =>
          looksOf(screen, viewport)
            .filter((look) => known.looks?.includes(look) ?? true)
            .map((look) => `${screen.name} ${viewport} ${look}: ${known.finding}`),
        ),
    ),
  );

interface Tab {
  readonly page: Page;
  readonly errors: string[];
  readonly refused: string[];
  close(): Promise<void>;
}

interface Shot {
  readonly file: string;
  readonly screen: string;
  readonly path: string;
  readonly viewport: Viewport;
  readonly look: Look;
}

const root = resolve(import.meta.dirname, "../../..");
let stack: WebStack;
let atlas: Atlas;
let out: string | undefined;
const tabs = new Map<string, Tab>();
const shots: Shot[] = [];
const findings: string[] = [];

const tabOf = (viewport: Viewport, signedIn: boolean) => {
  const tab = tabs.get(`${viewport}-${signedIn}`);
  if (tab === undefined) throw new Error(`no ${viewport} tab, signed in: ${signedIn}`);
  return tab;
};

beforeAll(async () => {
  stack = await startWebStack(OWNER);
  const configured = process.env.FYRDEN_GALLERY_DIR;
  out = configured ? resolve(root, configured) : join(stack.scratch, "gallery");
  await mkdir(out, { recursive: true });
  atlas = await seedAtlas(stack);
  const session = await stack.page.context().storageState();
  for (const { name, options } of VIEWPORTS)
    for (const signedIn of [true, false]) {
      const opened = await stack.open({
        ...options,
        ...(signedIn && { storageState: session }),
      });
      const errors: string[] = [];
      opened.page.on("pageerror", (error) => errors.push(error.message));
      tabs.set(`${name}-${signedIn}`, { ...opened, errors });
    }
}, 300_000);

afterAll(async () => {
  try {
    if (out !== undefined && shots.length > 0) {
      const rows = shots.map(
        (s) =>
          `| ${s.screen} | \`${s.path}\` | ${s.viewport} | ${s.look} | [${s.file}](${s.file}) |`,
      );
      await writeFile(
        join(out, "INDEX.md"),
        [
          "# Fyrden web UI gallery",
          "",
          `\`${OWNER}/${REPO}\` seeded by \`tools/ci/e2e/gallery-fixture.ts\`, drawn in ${stack.browser}. Desktop 1440×900; phone 390×844 at device scale factor 2; narrow 320×800, both with touch and without mobile emulation. Full-page captures.`,
          "",
          "| Screen | Path | Viewport | Look | File |",
          "|---|---|---|---|---|",
          ...rows,
          "",
          "## Findings",
          "",
          ...(findings.length > 0 ? findings.map((f) => `- ${f}`) : ["None."]),
          "",
        ].join("\n"),
      );
    }
  } finally {
    await Promise.allSettled([...tabs.values()].map((tab) => tab.close()));
    await stack?.stop();
  }
});

async function settle(page: Page): Promise<void> {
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

function widths(page: Page): Promise<{ scrollWidth: number; innerWidth: number }> {
  return page.evaluate(() => {
    const view = globalThis as unknown as {
      document: { documentElement: { scrollWidth: number } };
      innerWidth: number;
    };
    return { scrollWidth: view.document.documentElement.scrollWidth, innerWidth: view.innerWidth };
  });
}

async function capture(screen: Screen, viewport: Viewport, look: Look): Promise<void> {
  const { page, errors, refused } = tabOf(viewport, screen.signedIn);
  const path = screen.path(atlas);
  const refusedBefore = refused.length;
  const errorsBefore = errors.length;
  await visit(page, `${stack.origin}${path}`);
  await screen.drawn?.(page);
  await settle(page);
  const file = `${String(SCREENS.indexOf(screen) + 1).padStart(2, "0")}-${screen.name}-${viewport}-${look}.png`;
  await page.screenshot({
    path: join(out ?? stack.scratch, file),
    fullPage: true,
    animations: "disabled",
    caret: "hide",
  });
  shots.push({ file, screen: screen.name, path, viewport, look });
  const { scrollWidth, innerWidth } = await widths(page);
  await consoleDrained(page);
  const found = [
    ...(scrollWidth > innerWidth ? [`overflow: ${scrollWidth} > ${innerWidth}`] : []),
    ...(await violations(page)).map((v) => `axe: ${v}`),
    ...errors.slice(errorsBefore).map((e) => `page error: ${e}`),
    ...refused.slice(refusedBefore).map((r) => `refused: ${r}`),
  ];
  findings.push(
    ...found.map((f) => `${screen.name} ${viewport} ${look}: ${f.replace(/\s+/g, " ")}`),
  );
}

describe("the screenshot gallery", () => {
  for (const screen of SCREENS)
    it(`captures ${screen.name}`, { timeout: 600_000 }, async () => {
      for (const { name: viewport } of VIEWPORTS) {
        const { page } = tabOf(viewport, screen.signedIn);
        for (const colorScheme of SCHEMES) {
          await page.emulateMedia({ colorScheme });
          await capture(screen, viewport, colorScheme);
        }
      }
    });

  it("captures pages under forced colours", { timeout: 600_000 }, async () => {
    for (const screen of SCREENS.filter((s) => s.forcedColors))
      for (const viewport of FORCED_VIEWPORTS) {
        const { page } = tabOf(viewport, screen.signedIn);
        await page.emulateMedia({ colorScheme: "light", forcedColors: "active" });
        try {
          await capture(screen, viewport, "forced-colors");
          expect(
            await page.evaluate(
              () =>
                (
                  globalThis as unknown as { matchMedia(query: string): { matches: boolean } }
                ).matchMedia("(forced-colors: active)").matches,
            ),
            `${screen.name}, ${viewport}: forced colours on`,
          ).toBe(true);
        } finally {
          await page.emulateMedia({ forcedColors: "none" });
        }
      }
  });

  it("finds exactly the known findings", () => {
    expect(findings.toSorted()).toEqual(knownFindings().toSorted());
  });
});
