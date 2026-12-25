// A screenshot gallery of key pages for people to look over, not a pixel diff: a
// seeded `ada/atlas` and the documentation drawn at 1440, 390 and 320 pixels in light and dark, and some pages under
// forced colours. Every capture is settled first, then checked for horizontal overflow,
// refusals under the Content Security Policy, uncaught page errors and the WCAG 2.2 A and AA
// violations axe finds (`target-size` but on web-stack's `UNDERSIZED_TARGETS`); the run fails
// unless what it finds is exactly `KNOWN`. PNGs and INDEX.md go to FYRDEN_GALLERY_DIR (absolute,
// or relative to the repository root), best given fresh, or else to the stack's scratch
// directory, removed with it. Needs `pnpm --filter @fyrden/web build` first (turbo
// does it).
import { access, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { BrowserContextOptions, Locator, Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type Atlas,
  BLOB_PATH,
  ISSUE_TITLE,
  OPEN_PULL_TITLE,
  OWNER,
  REPO,
  SEARCH_TERM,
  seedAtlas,
} from "./gallery-fixture.js";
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
  /** The page's document title: what says it is this screen and not a sign-in or error page. */
  readonly title: (atlas: Atlas) => string;
  /** The page's level-one heading, where the title alone does not tell its states apart. */
  readonly heading?: string;
  readonly signedIn: boolean;
  readonly forcedColors?: boolean;
  readonly drawn?: (page: Page) => Promise<void>;
  /** Data only this screen shows, made once before its first capture. */
  readonly seeded?: () => Promise<void>;
}

const R = `/${OWNER}/${REPO}`;
const IN_REPO = `${OWNER}/${REPO} · Fyrden`;
const highlightedDiffs = (page: Page, within: Page | Locator = page) =>
  within
    .locator('[data-highlighter]:not([data-drawn="text"])')
    .filter({ has: page.locator('diffs-container [style*="--diffs-token-light"]') });
const highlighted = (page: Page) =>
  see(page.locator(".markdown pre > code span").first()).toBeAttached();
const SCREENS: readonly Screen[] = [
  {
    name: "home-signed-out",
    path: () => "/",
    title: () => "Fyrden",
    heading: "Fyrden",
    signedIn: false,
  },
  {
    name: "home-signed-in",
    path: () => "/",
    title: () => "Fyrden",
    heading: "Your repositories",
    signedIn: true,
  },
  {
    name: "repo-home",
    path: () => R,
    title: () => IN_REPO,
    signedIn: true,
    forcedColors: true,
    drawn: highlighted,
  },
  {
    name: "blob",
    path: () => `${R}/blob/main/${BLOB_PATH}`,
    title: () => `${BLOB_PATH} · ${IN_REPO}`,
    signedIn: true,
    drawn: (page) => see(settledFileView(page)).toBeVisible({ timeout: FILE_VIEW_SETTLED_MS }),
  },
  {
    name: "commits",
    path: () => `${R}/commits`,
    title: () => `Commits · ${IN_REPO}`,
    signedIn: true,
  },
  {
    name: "pulls",
    path: () => `${R}/pulls`,
    title: () => `Pull requests · ${IN_REPO}`,
    signedIn: true,
  },
  {
    name: "pull-conversation",
    path: (a) => `${R}/pull/${a.pulls.open}`,
    title: (a) => `${OPEN_PULL_TITLE} · Pull request #${a.pulls.open} · ${IN_REPO}`,
    signedIn: true,
    forcedColors: true,
    drawn: (page) => see(page.getByRole("navigation", { name: "Stack" })).toBeVisible(),
  },
  {
    name: "pull-files",
    path: (a) => `${R}/pull/${a.pulls.open}/files`,
    title: () => `Files · ${OPEN_PULL_TITLE} · ${IN_REPO}`,
    signedIn: true,
    drawn: async (page) => {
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
    },
  },
  {
    name: "issue",
    path: (a) => `${R}/issues/${a.issue}`,
    title: (a) => `${ISSUE_TITLE} · Issue #${a.issue} · ${IN_REPO}`,
    signedIn: true,
    forcedColors: true,
    drawn: highlighted,
  },
  {
    name: "inbox",
    path: () => "/notifications",
    title: () => "Inbox · Fyrden",
    signedIn: true,
    forcedColors: true,
  },
  {
    name: "search",
    path: () => `/search?q=${encodeURIComponent(`${SEARCH_TERM} repo:${OWNER}/${REPO}`)}`,
    title: () => "Search · Fyrden",
    signedIn: true,
  },
  {
    name: "agents",
    path: () => "/settings/agents",
    title: () => "Agents · Fyrden",
    signedIn: true,
  },
  {
    name: "docs-index",
    path: () => "/docs",
    title: () => "Docs · Fyrden",
    heading: "Fyrden documentation",
    signedIn: false,
  },
  {
    name: "docs-page",
    path: () => "/docs/cli-and-sdk",
    title: () => "CLI and SDK · Docs · Fyrden",
    heading: "CLI and SDK",
    signedIn: false,
    forcedColors: true,
  },
  {
    name: "repo-settings",
    path: () => `${R}/settings`,
    title: () => `Settings · ${IN_REPO}`,
    signedIn: true,
    seeded: async () => {
      const rulesets = `/repos/${OWNER}/${REPO}/rulesets`;
      await stack.rest("POST", rulesets, {
        name: "Keep release branches",
        enforcement: "active",
        target: "branch",
        conditions: { ref_name: { include: ["refs/heads/release/*"], exclude: [] } },
        rules: [{ type: "deletion" }, { type: "non_fast_forward" }],
      });
      await stack.rest("POST", rulesets, {
        name: "Version tags",
        enforcement: "evaluate",
        target: "tag",
        conditions: { ref_name: { include: ["refs/tags/v*"], exclude: [] } },
        rules: [{ type: "deletion" }],
      });
    },
  },
  {
    name: "ruleset-new",
    path: () => `${R}/settings/rules/new`,
    title: () => `New ruleset · Rulesets · ${IN_REPO}`,
    signedIn: true,
    forcedColors: true,
  },
];

/**
 * What the gallery finds in `apps/web` and does not fail on, each entry to be removed with its
 * fix: the run fails on a finding not listed here and on a listed one it no longer finds.
 */
const KNOWN: readonly {
  readonly screens: readonly string[];
  readonly viewports?: readonly Viewport[];
  readonly looks?: readonly Look[];
  readonly finding: string;
}[] = [];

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
  const configured = process.env.FYRDEN_GALLERY_DIR;
  if (process.env.CI && !configured)
    throw new Error("Under CI the gallery needs FYRDEN_GALLERY_DIR: the upload step reads it.");
  stack = await startWebStack(OWNER);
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

let indexed = false;

async function writeIndex(into: string): Promise<void> {
  const rows = shots.map(
    (s) => `| ${s.screen} | \`${s.path}\` | ${s.viewport} | ${s.look} | [${s.file}](${s.file}) |`,
  );
  await writeFile(
    join(into, "INDEX.md"),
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
  indexed = true;
}

afterAll(async () => {
  try {
    if (out !== undefined && shots.length > 0 && !indexed) await writeIndex(out);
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
  const answer = await visit(page, `${stack.origin}${path}`);
  expect(answer?.status(), `${screen.name}: the answer's status`).toBeGreaterThanOrEqual(200);
  expect(answer?.status(), `${screen.name}: the answer's status`).toBeLessThan(300);
  const wanted = new URL(path, stack.origin);
  const at = new URL(page.url());
  expect(`${at.pathname}${at.search}`, `${screen.name}: where it ended`).toBe(
    `${wanted.pathname}${wanted.search}`,
  );
  await see(page).toHaveTitle(screen.title(atlas));
  if (screen.heading !== undefined)
    await see(
      page.getByRole("heading", { level: 1, name: screen.heading, exact: true }),
    ).toBeVisible();
  await see(page.locator("header.site details.account-menu")).toHaveCount(screen.signedIn ? 1 : 0);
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
      await screen.seeded?.();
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

  it("writes every capture and INDEX.md", async () => {
    const dir = out ?? stack.scratch;
    await writeIndex(dir);
    const forced = SCREENS.filter((s) => s.forcedColors).length * FORCED_VIEWPORTS.length;
    expect(shots).toHaveLength(SCREENS.length * VIEWPORTS.length * SCHEMES.length + forced);
    for (const file of ["INDEX.md", ...shots.map((s) => s.file)]) await access(join(dir, file));
  });

  it("finds exactly the known findings", () => {
    expect(findings.toSorted()).toEqual(knownFindings().toSorted());
  });
});
