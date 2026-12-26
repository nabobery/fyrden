// Pull requests in a real browser (Chromium through Playwright) against both
// Workers under one wrangler dev: a person opens a pull request from a
// pushed branch, discusses it, reads its files drawn by the diff renderer
// (hostile file names and lines staying inert), comments on a line from the
// keyboard, replies, resolves and applies a suggestion, reviews, updates the
// branch and squash-merges it, and resolves another one's conflict in the
// web editor. Every page it visits is checked with axe for WCAG 2.x A and
// AA. Needs `pnpm --filter @fyrden/web build` first (turbo does it).
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { mentionsToken } from "@fyrden/domain";
import type { Locator, Page, Route } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FJORD, type Scheme } from "../../../apps/web/app/lib/fjord.js";
import { eventually } from "./forge.js";
import {
  accessible,
  accessibleInEveryTheme,
  composerActionsOutOfOrder,
  crowdedLabelChips,
  holdRoute,
  LAYOUT_LABELS,
  reload,
  rgbOf,
  route,
  see,
  startWebStack,
  statusOf,
  unroute,
  visit,
  type WebStack,
  withRoute,
} from "./web-stack.js";

let stack: WebStack;
let page: Page;
const handle = "ada";
const name = "prs";
let work = "";
let remote = "";
const HOSTILE_FILE = "<img src=x onerror=window.pwned=1>.md";

async function inert(): Promise<void> {
  expect(await page.evaluate(() => (globalThis as { pwned?: unknown }).pwned)).toBeUndefined();
}

const visiblePullState = (on: Page) =>
  on.getByRole("main").locator(".status-badge").filter({ visible: true });

const lines = (n: number) => Array.from({ length: n }, (_, i) => `const line${i + 1} = ${i + 1};`);

/** Pushes `branch`, made from `from` (main by default) with `files` written over it. */
async function pushBranch(
  branch: string,
  files: Record<string, string>,
  from = "main",
): Promise<void> {
  await stack.git(["checkout", "-q", "-B", branch, from], work);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(work, path)), { recursive: true });
    await writeFile(join(work, path), content);
  }
  await stack.git(["add", "-A"], work);
  await stack.git(["commit", "-q", "-m", branch], work);
  await stack.git(["push", "-q", remote, branch], work);
}

let topics = 0;
/** A new branch changing a line of src/app.ts into markup and adding a hostile file name: its name. */
async function pushTopic(): Promise<string> {
  const branch = `topic-${++topics}`;
  const changed = lines(12);
  changed[2] = `const html = "<script>window.pwned=2</script>";`;
  await pushBranch(branch, {
    "src/app.ts": `${changed.join("\n")}\n`,
    [HOSTILE_FILE]: "<svg onload=window.pwned=3>\n",
  });
  return branch;
}

/** A pull request of `head` into main, opened through REST (by ada unless `token` is another's): its number. */
async function openPull(
  head: string,
  title: string,
  { body, token }: { body?: string; token?: string } = {},
): Promise<number> {
  const pull = await stack.rest<{ number: number }>(
    "POST",
    `/repos/${handle}/${name}/pulls`,
    { title, head, base: "main", body },
    token,
  );
  return pull.number;
}

/** Commits a new file to `branch` through the API: its pull request's head moves. */
async function pushFile(branch: string, path: string): Promise<void> {
  await stack.rest("PUT", `/repos/${handle}/${name}/contents/${path}`, {
    message: `Add ${path}`,
    branch,
    content: Buffer.from(`${path}\n`).toString("base64"),
  });
}

async function headOf(number: number): Promise<string> {
  const pull = await stack.rest<{ head: { sha: string } }>(
    "GET",
    `/repos/${handle}/${name}/pulls/${number}`,
  );
  return pull.head.sha;
}

async function reviewForm(on: Page): Promise<Locator> {
  const disclosure = on.locator("details.review-disclosure");
  if ((await disclosure.count()) > 0 && (await disclosure.getAttribute("open")) === null)
    await disclosure.locator("summary").click();
  return on.locator("section.review-form");
}

/** A pull request of a new topic branch, its conversation open in the page: its number. */
async function visitTopicPull(title: string): Promise<number> {
  const number = await openPull(await pushTopic(), title);
  await visit(page, `${stack.origin}/${handle}/${name}/pull/${number}`);
  return number;
}

/** A pull request of a new topic branch, its files open in the page: its number and src/app.ts. */
async function visitTopicFiles(title: string) {
  const number = await openPull(await pushTopic(), title);
  await visit(page, `${stack.origin}/${handle}/${name}/pull/${number}/files`);
  return { number, file: page.locator("section.file", { hasText: "src/app.ts" }) };
}

/** The session's highlighter `file` is drawn with, and whether it runs in workers. */
async function drawnWith(
  file: Locator,
  highlighter: "highlights" | "shiki-js" | "plain",
  pool: "workers" | "none",
): Promise<Locator> {
  const view = file.locator("[data-highlighter]");
  await see(view).toHaveAttribute("data-highlighter", highlighter, { timeout: 30_000 });
  await see(view).toHaveAttribute("data-pool", pool, { timeout: 30_000 });
  return view;
}

/**
 * `file` drawn with `highlighter`, its code in syntax colours: plain text is
 * drawn in one colour (`const lineN = N;` takes at least three highlighted).
 */
async function highlightedWith(
  file: Locator,
  highlighter: "highlights" | "shiki-js",
  pool: "workers" | "none",
): Promise<void> {
  const view = await drawnWith(file, highlighter, pool);
  await expect
    .poll(
      () =>
        view.locator("diffs-container").evaluate((el) => {
          const colours = new Set<string>();
          const tokens = el.shadowRoot?.querySelectorAll("[style*='--diffs-token-light']") ?? [];
          for (const token of tokens) {
            const colour = /--diffs-token-light:\s*([^;]+)/.exec(token.getAttribute("style") ?? "");
            if (colour?.[1]) colours.add(colour[1].trim());
          }
          return colours.size;
        }),
      { timeout: 30_000 },
    )
    .toBeGreaterThanOrEqual(3);
}

function rgb(hex: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

const fillsOf = (scheme: Scheme) => ({
  added: rgb(scheme.diff.added),
  removed: rgb(scheme.diff.removed),
  keyword: rgb(scheme.syntax.keyword),
});

function renderedFills(file: Locator) {
  return file
    .locator("diffs-container")
    .first()
    .evaluate((host) => {
      const { getComputedStyle } = globalThis as unknown as {
        getComputedStyle(element: unknown): { backgroundColor: string; color: string };
      };
      const root = (
        host as unknown as {
          shadowRoot: {
            querySelector(selector: string): unknown;
            querySelectorAll(selector: string): Iterable<{ textContent: string | null }>;
          };
        }
      ).shadowRoot;
      const fill = (selector: string) => {
        const line = root.querySelector(selector);
        return line ? getComputedStyle(line).backgroundColor : null;
      };
      const keyword = [...root.querySelectorAll("[data-line] span")].find(
        (span) => span.textContent?.trim() === "const",
      );
      return {
        added: fill('[data-line][data-line-type="change-addition"]'),
        removed: fill('[data-line][data-line-type="change-deletion"]'),
        keyword: keyword ? getComputedStyle(keyword).color : null,
      };
    });
}

async function filledAs(file: Locator, scheme: Scheme): Promise<void> {
  const line = (type: string) =>
    file.locator(`diffs-container [data-line][data-line-type="${type}"]`).first();
  await see(line("change-addition")).toHaveCSS("background-color", rgb(scheme.diff.added));
  await see(line("change-deletion")).toHaveCSS("background-color", rgb(scheme.diff.removed));
}

async function selectedIn(file: Locator, fill: string): Promise<void> {
  const drawn = file.locator("diffs-container").first();
  await see(drawn.locator("[data-line][data-selected-line]").first()).toHaveCSS(
    "background-color",
    fill,
  );
  await see(drawn.locator("[data-column-number][data-selected-line]").first()).toHaveCSS(
    "background-color",
    fill,
  );
}

async function openLineComment(file: Locator): Promise<void> {
  await file.getByText("Comment on lines").focus();
  await page.keyboard.press("Enter");
}

/** `first` and enough files after it to need a second page of changed files. */
const pagedFiles = (first: string): Record<string, string> => ({
  [first]: `${lines(4).join("\n")}\n`,
  ...Object.fromEntries(
    Array.from({ length: 30 }, (_, i) => [`more/file-${String(i).padStart(2, "0")}.txt`, `${i}\n`]),
  ),
});

async function nextFrames(on: Page): Promise<void> {
  await on.evaluate(
    "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))",
  );
}

/**
 * A new page of pull request `number`'s files where a comment on line 99 of `path` was sent
 * before the page's scripts ran, refused, and the answer's page then ran its scripts.
 */
async function refusedBeforeScripts(number: number, path: string, text: string): Promise<Page> {
  const early = await page.context().newPage();
  const scripts = Promise.withResolvers<void>();
  await route(early, /\.js(\?|$)/, async (held: Route) => {
    await scripts.promise;
    await held.continue().catch(() => undefined);
  });
  try {
    const files = `${stack.origin}/${handle}/${name}/pull/${number}/files`;
    await early.goto(files, { waitUntil: "commit" });
    const file = early.locator("section.file", { hasText: path });
    await file.getByText("Comment on lines").click();
    await file.getByLabel("Line", { exact: true }).fill("99");
    await file.getByLabel(/^Comment \(Markdown/).fill(text);
    const answered = early.waitForResponse((r) => r.request().method() === "POST");
    await file.getByRole("button", { name: "Add comment" }).click();
    await answered;
    scripts.resolve();
    await see(file.locator(".line-fields-toggle")).toBeVisible();
    await see(file.getByRole("alert")).toBeVisible();
    await see(file.getByLabel(/^Comment \(Markdown/)).toHaveValue(text);
    return early;
  } catch (error) {
    scripts.resolve();
    await early.close();
    throw error;
  }
}

beforeAll(async () => {
  stack = await startWebStack(handle, {
    rateLimits: { RATE_LIMIT_EXPENSIVE: 1_000, RATE_LIMIT_READ: 1_000, RATE_LIMIT_WRITE: 1_000 },
  });
  page = stack.page;
  await stack.rest("POST", "/user/repos", { name });
  const { token } = await stack.rest<{ token: string }>("POST", "/user/git-tokens", {});
  remote = `http://x-access-token:${token}@127.0.0.1:${stack.port}/${handle}/${name}.git`;
  work = join(stack.scratch, "work");
  await mkdir(join(work, "src"), { recursive: true });
  await stack.git(["init", "-q", "-b", "main", work], stack.scratch);
  await writeFile(join(work, "src/app.ts"), `${lines(12).join("\n")}\n`);
  await writeFile(join(work, "README.md"), "# PRs\n");
  await stack.git(["add", "-A"], work);
  await stack.git(["commit", "-q", "-m", "first"], work);
  await stack.git(["push", "-q", remote, "main"], work);
}, 240_000);

afterAll(async () => {
  const output = stack?.output() ?? "";
  await stack?.stop();
  expect(
    output
      .split("\n")
      .filter((l) => !l.startsWith("[wrangler:info]"))
      .filter(mentionsToken),
  ).toEqual([]);
});

describe("pull requests in the web UI", () => {
  it("opens a pull request from a branch, with a hostile title and description", async () => {
    await stack.rest("POST", "/user/repos", { name: "no-pulls" });
    await visit(page, `${stack.origin}/${handle}/no-pulls/pulls`);
    await see(page.getByText("No open pull requests.")).toBeVisible();
    await accessible(page, "empty pull request list");
    const branch = await pushTopic();
    await visit(page, `${stack.origin}/${handle}/${name}/pulls`);
    await page.getByText("New pull request").click();
    await page.getByLabel("Head branch (with the changes)").fill(branch);
    await page.getByLabel("Title").fill("<img src=x onerror=window.pwned=4> Change");
    await page
      .getByLabel("Description (Markdown, optional)")
      .fill("Hello <script>window.pwned=5</script> [x](javascript:window.pwned=6)");
    await accessible(page, "new pull request form");
    await page.getByRole("button", { name: "Open pull request" }).click();
    await see(page).toHaveURL(new RegExp(`^${stack.origin}/${handle}/${name}/pull/\\d+$`));
    await see(page.getByRole("heading", { level: 1 })).toContainText(
      "<img src=x onerror=window.pwned=4> Change",
    );
    await inert();
    expect(await page.locator(".markdown a[href^='javascript']").count()).toBe(0);
    await accessible(page, "pull request");
  });

  it("comments on the conversation, drafts it and makes it ready again", async () => {
    await visitTopicPull("Discussed");
    const composer = page.getByRole("region", { name: "Add a comment" });
    const editor = composer.getByLabel("Comment (Markdown)");
    const send = composer.getByRole("button", { name: "Comment", exact: true });
    await composer.getByRole("tab", { name: "Preview" }).click();
    await send.click();
    await see(composer.getByRole("tab", { name: "Write" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await see(editor).toBeFocused();
    await editor.fill("Looks **good** <img src=x onerror=window.pwned=7>");
    await composer.getByRole("tab", { name: "Preview" }).click();
    await see(composer.getByRole("tabpanel").locator("strong", { hasText: "good" })).toBeVisible();
    await inert();
    await accessible(page, "comment preview");
    await composer.getByRole("tab", { name: "Write" }).click();
    await see(composer.getByRole("button", { name: "Close with comment" })).toBeVisible();
    await editor.press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
    await see(statusOf(page)).toHaveText("Comment added.");
    await see(editor).toHaveValue("");
    await see(composer.getByRole("button", { name: "Close pull request" })).toBeVisible();
    await see(page.locator(".timeline strong", { hasText: "good" })).toBeVisible();
    await editor.fill("Sent from the preview");
    await composer.getByRole("tab", { name: "Preview" }).click();
    await send.click();
    await see(page.locator(".timeline", { hasText: "Sent from the preview" })).toBeVisible();
    await see(composer.getByRole("tab", { name: "Write" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await see(editor).toHaveValue("");
    await page.getByRole("button", { name: "Convert to draft" }).click();
    await see(visiblePullState(page)).toHaveText("Draft");
    const blockedMerge = page.getByRole("button", { name: "Merge pull request" });
    await see(blockedMerge).toBeDisabled();
    await blockedMerge.hover();
    await see(blockedMerge).toHaveCSS("background-color", rgbOf(FJORD.light.page.panel));
    await see(blockedMerge).toHaveCSS("border-color", rgbOf(FJORD.light.page.border));
    await see(blockedMerge).toHaveCSS("color", rgbOf(FJORD.light.page.muted));
    await page.getByRole("button", { name: "Ready for review" }).click();
    await see(visiblePullState(page)).toHaveText("Open");
    const reactions = page
      .locator("section", { has: page.getByRole("heading", { name: "Description" }) })
      .getByRole("list", { name: "Reactions" });
    const picker = reactions.locator(".reaction-picker > summary");
    for (const target of [picker, reactions.getByRole("button")])
      for (const box of await Promise.all((await target.all()).map((t) => t.boundingBox())))
        expect(Math.min(box?.width ?? 0, box?.height ?? 0)).toBeGreaterThanOrEqual(24);
    await picker.click();
    for (const box of await Promise.all(
      (await reactions.getByRole("list", { name: "More reactions" }).getByRole("button").all()).map(
        (b) => b.boundingBox(),
      ),
    ))
      expect(Math.min(box?.width ?? 0, box?.height ?? 0)).toBeGreaterThanOrEqual(24);
    await reactions.getByRole("button", { name: "Hooray" }).click();
    const hooray = reactions.getByRole("button", { name: "Hooray 1" });
    await see(hooray).toHaveAttribute("aria-pressed", "true");
    await inert();
    await accessible(page, "pull request with a comment");
    await hooray.click();
    await see(statusOf(page)).toHaveText("Reaction taken back.");
    await see(reactions.getByRole("button", { name: /^Hooray \d/ })).toHaveCount(0);
    const sidebar = page.getByRole("complementary");
    await sidebar.getByLabel("Assign (a handle)").fill(handle);
    await sidebar.getByRole("button", { name: "Assign", exact: true }).click();
    await see(statusOf(page)).toHaveText("Assigned.");
    await see(sidebar.getByRole("list", { name: "Its assignees" })).toContainText("you");
    await accessible(page, "pull request with an assignee");
    // A comment's time is its permalink: the page starts with it, marked (reaching it from
    // elsewhere scrolls: see the references test).
    const first = page.locator(".timeline li[id^='comment-']").first();
    await first.getByRole("link").first().click();
    await see(page).toHaveURL(/\?comment=\d+#comment-\d+$/);
    await see(first.locator("article.linked")).toHaveCount(1);
  });

  it("keeps the reaction picker on screen at 320 pixels beside four reactions", async () => {
    const number = await openPull(await pushTopic(), "Reacted to");
    for (const content of ["+1", "laugh", "heart", "rocket"])
      await stack.rest("POST", `/repos/${handle}/${name}/issues/${number}/reactions`, { content });
    try {
      await page.setViewportSize({ width: 320, height: 900 });
      await visit(page, `${stack.origin}/${handle}/${name}/pull/${number}`);
      const reactions = page
        .locator("section", { has: page.getByRole("heading", { name: "Description" }) })
        .getByRole("list", { name: "Reactions" });
      await see(reactions.getByRole("button", { name: /^Rocket 1/ })).toBeVisible();
      await reactions.locator(".reaction-picker > summary").click();
      const more = reactions.getByRole("list", { name: "More reactions" });
      await see(more).toBeVisible();
      const box = await more.boundingBox();
      expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
      expect((box?.x ?? 0) + (box?.width ?? Number.POSITIVE_INFINITY)).toBeLessThanOrEqual(320);
      expect(await page.locator("html").evaluate((html) => html.scrollWidth)).toBe(320);
    } finally {
      await page.setViewportSize({ width: 1280, height: 720 });
    }
  });

  it("draws the files' changes, hostile names and lines as text", async () => {
    const number = await visitTopicPull("Drawn");
    await page.getByRole("link", { name: "Files changed" }).click();
    await see(page).toHaveURL(`${stack.origin}/${handle}/${name}/pull/${number}/files`);
    await see(page.getByRole("link", { name: HOSTILE_FILE })).toBeVisible();
    await see(page.locator("diffs-container")).toHaveCount(2, { timeout: 30_000 });
    const drawn = page.locator("diffs-container");
    await see(drawn.getByText('const html = "<script>window.pwned=2</script>";')).toBeVisible({
      timeout: 30_000,
    });
    await see(drawn.getByText("<svg onload=window.pwned=3>")).toBeVisible();
    await inert();
    // Highlights' lexers drew it, in the workers: its tokens (on the changed lines'
    // additions, deletions and word changes too) pass axe's contrast in both schemes.
    const file = page.locator("section.file", { hasText: "src/app.ts" });
    await highlightedWith(file, "highlights", "workers");
    // Axe alone cannot show Fjord reached the renderer: today's colours would pass it too.
    expect(await renderedFills(file)).toEqual(fillsOf(FJORD.light));
    await page.emulateMedia({ colorScheme: "dark" });
    expect(await renderedFills(file)).toEqual(fillsOf(FJORD.dark));
    await page.emulateMedia({ colorScheme: "light" });
    await accessible(page, "files");
    await page.locator("header.site .account-menu > summary").click();
    await page.getByRole("button", { name: "Dark", exact: true }).click();
    await see(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await filledAs(file, FJORD.dark);
    await page.getByRole("button", { name: "System", exact: true }).click();
    await see(page.locator("html")).not.toHaveAttribute("data-theme", "dark");
    await filledAs(file, FJORD.light);
    for (const type of ["context", "change-addition"]) {
      await file
        .locator(`diffs-container [data-column-number][data-line-type="${type}"]`)
        .first()
        .click();
      await selectedIn(file, rgb(FJORD.light.diff.selected));
      await page.emulateMedia({ colorScheme: "dark" });
      await selectedIn(file, rgb(FJORD.dark.diff.selected));
      await page.emulateMedia({ colorScheme: "light" });
    }
    expect(stack.refused).toEqual([]);
  });

  it("draws with Shiki where Highlights cannot load or WebAssembly cannot run", async () => {
    const number = await openPull(await pushTopic(), "Drawn by Shiki");
    const files = `${stack.origin}/${handle}/${name}/pull/${number}/files`;
    const file = page.locator("section.file", { hasText: "src/app.ts" });
    const blocked = /\/assets\/pierre-highlights-[^/]+\.js$/;
    const aborted = new Set<string>();
    await withRoute(
      page,
      blocked,
      (route) => {
        aborted.add(new URL(route.request().url()).pathname);
        return route.abort();
      },
      async () => {
        await visit(page, files);
        await highlightedWith(file, "shiki-js", "workers");
        await accessible(page, "files drawn by Shiki");
      },
    );
    expect(aborted.size).toBe(1);
    const other = await page.context().newPage();
    try {
      await other.addInitScript(() => {
        (globalThis as unknown as { WebAssembly: { Module: unknown } }).WebAssembly.Module = () => {
          throw new Error("refused");
        };
      });
      await visit(other, files);
      await highlightedWith(
        other.locator("section.file", { hasText: "src/app.ts" }),
        "shiki-js",
        "workers",
      );
    } finally {
      await other.close();
    }
    // The highlighter's module that never arrives: Shiki once its 10 s are up.
    const held = await holdRoute(page, blocked);
    try {
      await visit(page, files);
      await highlightedWith(file, "shiki-js", "workers");
    } finally {
      await held.release();
    }
  }, 120_000);

  it("steps down to Shiki, then off the workers, as they fail, keeping threads and drafts", async () => {
    const { file } = await visitTopicFiles("Workers failing");
    await openLineComment(file);
    await file.getByLabel("Line", { exact: true }).fill("3");
    await file.getByLabel(/^Comment \(Markdown/).fill("Kept across highlighters.");
    await file.getByRole("button", { name: "Add comment" }).click();
    const thread = file.locator(".thread").first();
    await see(thread.getByText("Kept across highlighters.")).toBeVisible();
    await thread.getByLabel("Reply").fill("An unsent reply.");
    await highlightedWith(file, "highlights", "workers");
    const other = page.locator("section.file", { hasText: HOSTILE_FILE });
    await see(other.locator("[data-highlighter]")).toHaveAttribute(
      "data-highlighter",
      "highlights",
    );
    const crash = async () => {
      for (const worker of page.workers()) {
        await worker
          .evaluate(() => {
            // biome-ignore lint/style/noRestrictedGlobals: runs in the browser's worker: a throw outside the evaluate call, so the worker itself crashes.
            setTimeout(() => {
              throw new Error("crashed");
            }, 0);
          })
          .catch(() => {});
      }
    };
    await crash();
    await highlightedWith(file, "shiki-js", "workers");
    await see(other.locator("[data-highlighter]")).toHaveAttribute("data-highlighter", "shiki-js");
    await see(thread.getByText("Kept across highlighters.")).toBeVisible();
    await see(thread.getByLabel("Reply")).toHaveValue("An unsent reply.");
    await crash();
    await highlightedWith(file, "shiki-js", "none");
    await see(thread.getByLabel("Reply")).toHaveValue("An unsent reply.");
    await accessible(page, "files drawn without workers");
    await page.getByRole("link", { name: "Split" }).click();
    await see(page).toHaveURL(/[?&]style=split/);
    await highlightedWith(file, "shiki-js", "none");
  });

  it("steps down when the workers answer requests with errors", async () => {
    const number = await openPull(await pushTopic(), "Workers erring");
    const workers = /\/assets\/worker-[^/]+\.js$/;
    await withRoute(
      page,
      workers,
      async (route) => {
        const response = await route.fetch();
        const erring = `const fyrdenPost = self.postMessage.bind(self);
self.postMessage = (m, t) => fyrdenPost(m && m.requestType === "diff" ? { type: "error", id: m.id, error: "tokenizer failed" } : m, t);
`;
        await route.fulfill({ response, body: erring + (await response.text()) });
      },
      async () => {
        await visit(page, `${stack.origin}/${handle}/${name}/pull/${number}/files`);
        await highlightedWith(
          page.locator("section.file", { hasText: "src/app.ts" }),
          "shiki-js",
          "none",
        );
      },
    );
  });

  it("draws the changes as text, threads kept, when nothing highlights", async () => {
    const number = await openPull(await pushTopic(), "Nothing highlights");
    const files = `${stack.origin}/${handle}/${name}/pull/${number}/files`;
    const file = page.locator("section.file", { hasText: "src/app.ts" });
    const refused = /\/assets\/(worker|shiki)-[^/]+\.js$/;
    await withRoute(
      page,
      refused,
      (route) => route.abort(),
      async () => {
        await visit(page, files);
        const view = await drawnWith(file, "plain", "none");
        await see(view.locator("pre.patch-text")).toContainText(
          '+const html = "<script>window.pwned=2</script>";',
        );
        await inert();
        await openLineComment(file);
        await file.getByLabel("Line", { exact: true }).fill("3");
        await file.getByLabel(/^Comment \(Markdown/).fill("Read as text.");
        await file.getByRole("button", { name: "Add comment" }).click();
        await see(view.locator(".thread").getByText("Read as text.")).toBeVisible();
        await accessible(page, "files as text");
      },
    );
    // A teardown that never ends (the page's Highlights backend held while its workers
    // fail): plain once its 10 s are up, rather than drawing nothing.
    const workers = /\/assets\/worker-[^/]+\.js$/;
    await route(page, workers, (route) => route.abort());
    const held = await holdRoute(page, /\/assets\/highlights-[^/]+\.js$/);
    try {
      await visit(page, files);
      await drawnWith(file, "plain", "none");
    } finally {
      await held.release();
    }
    // Shiki on the page that never loads: plain once its 10 s are up, rather than nothing.
    const shiki = await holdRoute(page, /\/assets\/shiki-[^/]+\.js$/);
    try {
      await visit(page, files);
      await drawnWith(file, "plain", "none");
    } finally {
      await shiki.release();
      await unroute(page, workers);
    }
  }, 120_000);

  it("steps down when a pool does not start in time", async () => {
    const number = await openPull(await pushTopic(), "Themes held");
    const file = page.locator("section.file", { hasText: "src/app.ts" });
    // The pool waits on its themes before it starts any worker.
    const themes = await holdRoute(page, /\/assets\/fjord-themes-[^/]+\.js$/);
    try {
      await visit(page, `${stack.origin}/${handle}/${name}/pull/${number}/files`);
      await drawnWith(file, "shiki-js", "workers");
    } finally {
      await themes.release();
    }
    await highlightedWith(file, "shiki-js", "workers");
  }, 120_000);

  it("keeps the session's highlighter when a file left behind fails to load", async () => {
    const first = await openPull(await pushTopic(), "Left behind");
    const branch = `script-${++topics}`;
    await pushBranch(branch, { "lib/notes.js": `${lines(3).join("\n")}\n` });
    await openPull(branch, "Only a script");
    const workers = /\/assets\/worker-[^/]+\.js$/;
    await route(page, workers, (route) => route.abort());
    // The first page's TypeScript grammar, on the page's own thread, still loading.
    const grammar = await holdRoute(page, /\/assets\/typescript-[^/]+\.js$/);
    try {
      await visit(page, `${stack.origin}/${handle}/${name}/pull/${first}/files`);
      await drawnWith(page.locator("section.file", { hasText: "src/app.ts" }), "shiki-js", "none");
      await page.getByRole("link", { name: "Pull requests" }).first().click();
      await page.getByRole("link", { name: "Only a script" }).click();
      await page.getByRole("link", { name: "Files changed" }).click();
      const notes = page.locator("section.file", { hasText: "lib/notes.js" });
      await highlightedWith(notes, "shiki-js", "none");
      // The page left behind fails its load (the renderer logs it, and steps nothing down
      // in the same turn): this one stays highlighted.
      const logged = page.waitForEvent(
        "console",
        (m) => m.type() === "error" && /typescript-/.test(m.text()),
      );
      await grammar.abort();
      await logged;
      await see(notes.locator("[data-highlighter]")).toHaveAttribute(
        "data-highlighter",
        "shiki-js",
      );
      await highlightedWith(notes, "shiki-js", "none");
    } finally {
      await grammar.release();
      await unroute(page, workers);
    }
  });

  it("shows a file it fails to draw as text, its threads with it", async () => {
    const number = await openPull(await pushTopic(), "Drawing fails");
    const files = `${stack.origin}/${handle}/${name}/pull/${number}/files`;
    const file = page.locator("section.file", { hasText: "src/app.ts" });
    // Shiki on the page's own thread, which tokenizes as it draws.
    const workers = /\/assets\/worker-[^/]+\.js$/;
    await route(page, workers, (route) => route.abort());
    try {
      await visit(page, files);
      await highlightedWith(file, "shiki-js", "none");
      await openLineComment(file);
      await file.getByLabel("Line", { exact: true }).fill("3");
      await file.getByLabel(/^Comment \(Markdown/).fill("Still reachable.");
      await file.getByRole("button", { name: "Add comment" }).click();
      await see(file.locator(".thread").getByText("Still reachable.")).toBeVisible();
      // From now on its tokenizer throws (its regular expressions carry match indices).
      await page.evaluate(() => {
        const exec = RegExp.prototype.exec;
        RegExp.prototype.exec = function (this: RegExp, text: string) {
          if (this.hasIndices) throw new Error("tokenizer broke");
          return exec.call(this, text);
        };
      });
      await page.getByRole("link", { name: "Conversation" }).click();
      await see(page).toHaveURL(new RegExp(`/pull/${number}$`));
      await page.getByRole("link", { name: "Files changed" }).click();
      await see(page).toHaveURL(files);
      const text = file.locator("[data-drawn='text']");
      await see(text).toHaveAttribute("data-highlighter", "shiki-js", { timeout: 30_000 });
      await see(text.locator("pre.patch-text")).toContainText("+const html");
      await see(text.locator(".thread").getByText("Still reachable.")).toBeVisible();
      await accessible(page, "a file drawn as text");
    } finally {
      await unroute(page, workers);
    }
  });

  it("draws without workers where they cannot start or never answer", async () => {
    const number = await openPull(await pushTopic(), "No workers");
    const files = `${stack.origin}/${handle}/${name}/pull/${number}/files`;
    const file = page.locator("section.file", { hasText: "src/app.ts" });
    const workers = /\/assets\/worker-[^/]+\.js$/;
    await withRoute(
      page,
      workers,
      (route) => route.abort(),
      async () => {
        await visit(page, files);
        await highlightedWith(file, "shiki-js", "none");
      },
    );
    // A worker that loads and never answers: each pool gives up on its start (10 s).
    const silent = (route: Route) =>
      route.fulfill({ contentType: "text/javascript", body: "// silent\n" });
    await withRoute(page, workers, silent, async () => {
      await visit(page, files);
      await highlightedWith(file, "shiki-js", "none");
    });
  }, 120_000);

  it("comments on a line from the keyboard, replies and resolves", async () => {
    const { file } = await visitTopicFiles("Commented on a line");
    await openLineComment(file);
    await file.getByLabel("Line", { exact: true }).fill("3");
    await file.getByLabel(/^Comment \(Markdown/).fill("Why *this* line?");
    await file.getByRole("button", { name: "Add comment" }).click();
    await see(statusOf(file)).toHaveText("Comment added.");
    const thread = file.locator(".thread").first();
    await see(thread.getByText("Why this line?")).toBeVisible();
    await thread.getByLabel("Reply").fill("Because.");
    await thread.getByRole("button", { name: "Reply" }).click();
    await see(thread.locator(".thread-comments").getByText("Because.")).toBeVisible();
    await thread.getByRole("button", { name: "Resolve conversation" }).click();
    await see(thread.getByRole("button", { name: "Unresolve conversation" })).toBeVisible();
    await accessible(page, "files with a thread");
  });

  it("applies a suggested change to the head branch", async () => {
    const { number, file } = await visitTopicFiles("Suggested");
    await openLineComment(file);
    await file.getByLabel("Line", { exact: true }).fill("3");
    await file.getByLabel(/^Comment \(Markdown/).fill('```suggestion\nconst html = "";\n```');
    await file.getByRole("button", { name: "Add comment" }).click();
    await file.getByRole("button", { name: "Apply suggestion" }).click();
    await see(file.locator(".threads .badge", { hasText: "outdated" }).first()).toBeVisible();
    await see(statusOf(file).filter({ hasText: "Suggestion applied." })).toBeVisible();
    const pull = await stack.rest<{ head: { sha: string } }>(
      "GET",
      `/repos/${handle}/${name}/pulls/${number}`,
    );
    const commit = await stack.rest<{ commit: { message: string } }>(
      "GET",
      `/repos/${handle}/${name}/commits/${pull.head.sha}`,
    );
    expect(commit.commit.message).toContain("Apply suggestions from code review");
  });

  it("reviews, brings the branch up to date and squashes it into the base", async () => {
    const number = await openPull(await pushTopic(), "Change things");
    await stack.rest("PUT", `/repos/${handle}/${name}/contents/docs/later.md`, {
      message: "Add docs",
      content: Buffer.from("later\n").toString("base64"),
    });
    await visit(page, `${stack.origin}/${handle}/${name}/pull/${number}`);
    const review = await reviewForm(page);
    await see(review.getByLabel("Approve")).toBeDisabled();
    await review.getByLabel(/^Review comment/).fill("Reviewed the change.");
    await review.getByRole("button", { name: "Submit review" }).click();
    await see(statusOf(review)).toHaveText("Review submitted.");
    await see(page.locator(".timeline").getByText("Reviewed the change.")).toBeVisible();
    const merge = page.locator("section.merge-box");
    await merge.getByRole("button", { name: "Update branch" }).click();
    await see(merge.getByText("The branch is up to date with the base branch.")).toBeVisible();
    await see(merge.getByText("No conflicts with the base branch.")).toBeVisible({
      timeout: 60_000,
    });
    await accessible(page, "merge box");
    await merge.getByLabel("Squash and merge").check();
    await merge.locator("summary", { hasText: "Commit message" }).click();
    await merge.getByLabel("Commit title (optional)").fill(`Change things (#${number})`);
    await merge.getByRole("button", { name: "Merge pull request" }).click();
    await see(visiblePullState(page)).toHaveText("Merged", { timeout: 30_000 });
    await see(page.getByRole("log", { name: "Merge status" })).toHaveText(
      /^Merged into main as [0-9a-f]{7}\.$/,
    );
    await see(page.locator(".timeline-event")).toContainText("Merged");
    const main = await stack.rest<{ commit: { message: string } }>(
      "GET",
      `/repos/${handle}/${name}/commits/main`,
    );
    expect(main.commit.message.startsWith(`Change things (#${number})`)).toBe(true);
    await accessible(page, "merged pull request");
  });

  it("waits for the updated head to revalidate before allowing a merge", async () => {
    const number = await openPull(await pushTopic(), "Delayed branch update");
    await pushFile("main", `docs/update-${number}.md`);
    await visit(page, `${stack.origin}/${handle}/${name}/pull/${number}`);
    const merge = page.locator("section.merge-box");
    await see(merge.getByText("No conflicts with the base branch.")).toBeVisible({
      timeout: 60_000,
    });
    const previousHead = await headOf(number);
    const refreshHeld = Promise.withResolvers<void>();
    const releaseRefresh = Promise.withResolvers<void>();
    const dataUrl = `${stack.origin}/${handle}/${name}/pull/${number}.data*`;
    await route(page, dataUrl, async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      refreshHeld.resolve();
      await releaseRefresh.promise;
      await route.fulfill({ response });
    });
    const updated = merge.getByText("The branch is up to date with the base branch.");
    const submit = merge.getByRole("button", { name: "Merge pull request" });
    let updatedHead: string;
    try {
      await merge.getByRole("button", { name: "Update branch" }).click();
      await refreshHeld.promise;
      updatedHead = await headOf(number);
      expect(updatedHead).not.toBe(previousHead);
      await see(submit).toBeDisabled();
      await see(updated).toHaveCount(0);
      await see(merge.locator('input[name="sha"]')).toHaveValue(previousHead);
    } finally {
      releaseRefresh.resolve();
      await unroute(page, dataUrl);
    }
    await see(updated).toBeVisible();
    await see(merge.locator('input[name="sha"]')).toHaveValue(updatedHead);
    await see(submit).toBeEnabled();
    const request = page.waitForRequest(
      (req) =>
        req.method() === "POST" &&
        new URLSearchParams(req.postData() ?? "").get("intent") === "merge",
    );
    await submit.click();
    expect(new URLSearchParams((await request).postData() ?? "").get("sha")).toBe(updatedHead);
    await see(visiblePullState(page)).toHaveText("Merged", { timeout: 30_000 });
  });

  it("resolves a conflict in the web editor, from the keyboard", async () => {
    await pushBranch("clash", { "README.md": "# Clash\n" });
    const number = await openPull("clash", "Clash");
    const readme = await stack.rest<{ sha: string }>(
      "GET",
      `/repos/${handle}/${name}/contents/README.md`,
    );
    await stack.rest("PUT", `/repos/${handle}/${name}/contents/README.md`, {
      message: "Retitle",
      sha: readme.sha,
      content: Buffer.from("# Main\n").toString("base64"),
    });
    await visit(page, `${stack.origin}/${handle}/${name}/pull/${number}`);
    const banner = page.getByRole("region", { name: /^This branch has conflicts with/ });
    await see(banner).toBeVisible({ timeout: 60_000 });
    await see(page.locator("section.merge-box")).toContainText(
      "This branch has conflicts with the base branch.",
    );
    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const forcedColors of ["none", "active"] as const)
        for (const colorScheme of ["light", "dark"] as const) {
          await page.emulateMedia({ colorScheme, forcedColors });
          const box = await banner.boundingBox();
          expect(box && box.x >= 0 && box.x + box.width <= width, `${width}px`).toBe(true);
          if (forcedColors === "none") {
            const danger = rgbOf(FJORD[colorScheme].page.danger);
            await see(banner).toHaveCSS("border-left-color", danger);
            await see(banner).toHaveCSS("border-left-width", "4px");
            await see(banner.locator('h2 > [aria-hidden="true"]')).toHaveCSS("color", danger);
          }
          await see(banner.getByRole("link", { name: "Resolve conflicts" })).toBeVisible();
        }
    }
    await page.emulateMedia({ colorScheme: "light", forcedColors: "none" });
    await page.setViewportSize({ width: 1280, height: 900 });
    await accessible(page, "conversation with conflicts");
    await banner.getByRole("link", { name: "Resolve conflicts" }).click();
    await see(page).toHaveURL(new RegExp(`/pull/${number}/conflicts$`));
    await see(page.getByText("1 conflict left in this file.")).toBeVisible();
    await see(page.getByRole("region", { name: /^This branch has conflicts with/ })).toHaveCount(0);
    await accessible(page, "conflicts");
    for (const width of [320, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await see(page.getByRole("button", { name: "Commit merge" })).toBeVisible();
      expect(
        await page.locator("html").evaluate((html) => html.scrollWidth),
        `conflicts at ${width}px`,
      ).toBe(width);
    }
    await page.setViewportSize({ width: 1280, height: 720 });
    const editor = page.getByLabel(/^Resolved content of README\.md/);
    await see(editor).toHaveValue("<<<<<<< clash\n# Clash\n=======\n# Main\n>>>>>>> main\n");
    await page.getByRole("button", { name: "Next conflict" }).focus();
    await page.keyboard.press("Enter");
    await see(editor).toBeFocused();
    await page.getByRole("button", { name: "Keep both" }).focus();
    await page.keyboard.press("Enter");
    await see(page.getByText("No conflict markers left.", { exact: true })).toBeVisible();
    // The base moves again before the resolution is sent: it is refused, and the edit is
    // kept with the conflicts it was made against, never sent with a newer snapshot.
    const again = await stack.rest<{ sha: string }>(
      "GET",
      `/repos/${handle}/${name}/contents/README.md`,
    );
    await stack.rest("PUT", `/repos/${handle}/${name}/contents/README.md`, {
      message: "Retitle again",
      sha: again.sha,
      content: Buffer.from("# Main 2\n").toString("base64"),
    });
    await page.getByRole("button", { name: "Commit merge" }).click();
    await see(page.getByRole("alert")).toBeVisible();
    await see(
      page.getByText("The branches have moved since these conflicts were read"),
    ).toBeVisible();
    await see(editor).toHaveValue("# Clash\n# Main\n");
    await see(page.getByRole("button", { name: "Commit merge" })).toBeDisabled();
    await accessible(page, "conflicts moved");
    await page.getByRole("button", { name: "Read the conflicts again" }).click();
    await see(editor).toHaveValue("<<<<<<< clash\n# Clash\n=======\n# Main 2\n>>>>>>> main\n");
    await see(page.getByLabel("README.md (earlier edit, to copy from)")).toHaveValue(
      "# Clash\n# Main\n",
    );
    await editor.focus();
    await page.getByRole("button", { name: "Keep both" }).click();
    await page.getByRole("button", { name: "Commit merge" }).click();
    await see(statusOf(page).filter({ hasText: "Resolved" })).toBeVisible({
      timeout: 30_000,
    });
    await accessible(page, "conflicts resolved");
    const head = await stack.rest<{ parents: unknown[] }>(
      "GET",
      `/repos/${handle}/${name}/commits/clash`,
    );
    expect(head.parents).toHaveLength(2);
    const merged = await stack.rest<{ content: string }>(
      "GET",
      `/repos/${handle}/${name}/contents/README.md?ref=clash`,
    );
    expect(Buffer.from(merged.content, "base64").toString()).toBe("# Clash\n# Main 2\n");
  });

  it("draws only a window of a long file's lines, following the scroll", async () => {
    await pushBranch("big", {
      "big.txt": `${Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`).join("\n")}\n`,
    });
    const number = await openPull("big", "Big");
    await visit(page, `${stack.origin}/${handle}/${name}/pull/${number}/files`);
    const drawn = page.locator("section.file", { hasText: "big.txt" }).locator("diffs-container");
    await see(drawn.getByText("line 1", { exact: true })).toBeVisible({ timeout: 30_000 });
    const mounted = () =>
      drawn.evaluate(
        (el) =>
          (
            el as unknown as { shadowRoot: { querySelectorAll(s: string): { length: number } } }
          ).shadowRoot.querySelectorAll("[data-line]").length,
      );
    expect(await mounted()).toBeGreaterThan(0);
    expect(await mounted()).toBeLessThan(1000);
    await page.keyboard.press("End");
    await see(drawn.getByText("line 3000", { exact: true })).toBeVisible({ timeout: 30_000 });
    expect(await mounted()).toBeLessThan(1000);
    await accessible(page, "a long file");
    // Away and back within the app: the page unmounts and mounts again, its virtualizer
    // with it, and still follows the scroll.
    await page.getByRole("link", { name: "Conversation" }).click();
    await see(page.getByRole("heading", { name: "Conversation" })).toBeVisible();
    await page.getByRole("link", { name: "Files changed" }).click();
    await see(drawn.getByText("line 1", { exact: true })).toBeVisible({ timeout: 30_000 });
    expect(await mounted()).toBeLessThan(1000);
    await page.keyboard.press("End");
    await see(drawn.getByText("line 3000", { exact: true })).toBeVisible({ timeout: 30_000 });
    expect(await mounted()).toBeLessThan(1000);
  });

  it("asks for the verdict again when the head moves under an unfinished review", async () => {
    const author = await stack.rest<{ id: string }>("POST", "/admin/users", { handle: "bo" });
    const { token } = await stack.rest<{ token: string }>(
      "POST",
      `/admin/users/${author.id}/tokens`,
      {
        type: "pat",
        scopes: [],
        expires_in_days: 1,
      },
    );
    await stack.rest("PUT", `/repos/${handle}/${name}/collaborators/bo`, { permission: "pull" });
    await pushBranch("verdict", { "verdict.txt": "first\n" });
    const number = await openPull("verdict", "Verdict", { token });
    const first = await headOf(number);
    await visit(page, `${stack.origin}/${handle}/${name}/pull/${number}`);
    const review = await reviewForm(page);
    await see(review.locator("legend")).toContainText(first.slice(0, 7));
    await review.getByLabel("Approve").check();
    await review.getByLabel(/^Review comment/).fill("Read the first version.");
    await pushFile("verdict", "second.txt");
    const moved = await headOf(number);
    await page.getByRole("button", { name: "Convert to draft" }).click();
    await see(visiblePullState(page)).toHaveText("Draft");
    await see(review.locator("legend")).toContainText(moved.slice(0, 7));
    await see(review.getByRole("alert")).toContainText(
      `The pull request moved to ${moved.slice(0, 7)}`,
    );
    await see(review.getByLabel("Approve")).not.toBeChecked();
    await see(review.getByLabel("Comment", { exact: true })).toBeChecked();
    await see(review.getByLabel(/^Review comment/)).toHaveValue("Read the first version.");
    await accessible(page, "review of a moved head");
    await review.getByLabel("Approve").check();
    await review.getByRole("button", { name: "Submit review" }).click();
    await see(statusOf(review)).toHaveText("Review submitted.");
    await see(review.getByRole("alert")).toHaveCount(0);
    const { reviews } = await stack.rest<{ reviews: { state: string; commit_id: string }[] }>(
      "GET",
      `/repos/${handle}/${name}/pulls/${number}/reviews`,
    );
    expect(reviews.map((r) => [r.state, r.commit_id])).toEqual([["APPROVED", moved]]);
  });

  it("keeps unsent text while the page changes around it", async () => {
    await pushBranch("drafts", { "drafts.txt": `${lines(8).join("\n")}\n` });
    const number = await openPull("drafts", "Drafts");
    const first = await headOf(number);
    const pullApi = `/repos/${handle}/${name}/pulls/${number}`;
    const comment = (line: number, body: string) =>
      stack.rest("POST", `${pullApi}/comments`, {
        body,
        commit_id: first,
        path: "drafts.txt",
        line,
        side: "RIGHT",
      });
    await comment(2, '```suggestion\nconst line2 = "two";\n```');
    await comment(6, "A plain remark.");
    await visit(page, `${stack.origin}/${handle}/${name}/pull/${number}`);
    await page.locator("#comment-body").fill("An unsent comment.");
    const review = await reviewForm(page);
    await review.getByLabel(/^Review comment/).fill("A review meanwhile.");
    await review.getByRole("button", { name: "Submit review" }).click();
    await see(statusOf(review)).toHaveText("Review submitted.");
    await see(page.locator(".timeline").getByText("A review meanwhile.")).toBeVisible();
    await see(page.getByLabel("Comment (Markdown)")).toHaveValue("An unsent comment.");
    await page.getByRole("link", { name: "Files changed" }).click();
    const file = page.locator("section.file", { hasText: "drafts.txt" });
    const drawn = file.locator("diffs-container");
    await see(drawn.getByText("const line8 = 8;")).toBeVisible({ timeout: 30_000 });
    await drawn.locator('[data-column-number="3"]').first().click();
    await see(file.getByLabel("Line", { exact: true })).toHaveValue("3");
    await file.getByLabel(/^Comment \(Markdown/).fill("An unsent line comment.");
    await drawn.locator('[data-column-number="5"]').first().click();
    await see(file.getByLabel("Line", { exact: true })).toHaveValue("5");
    await see(file.getByLabel(/^Comment \(Markdown/)).toHaveValue("An unsent line comment.");
    // A reply being written survives its thread leaving the diff: applying the other
    // thread's suggestion moves the head, and both threads go outdated.
    const remark = file.locator(".thread", { hasText: "A plain remark." });
    await remark.getByLabel("Reply").fill("An unsent reply.");
    await file.getByRole("button", { name: "Apply suggestion" }).click();
    await see(statusOf(file).filter({ hasText: "Suggestion applied." })).toBeVisible();
    await see(file.locator(".threads .thread", { hasText: "A plain remark." })).toBeVisible();
    await see(remark.getByLabel("Reply")).toHaveValue("An unsent reply.");
    await see(file.getByLabel(/^Comment \(Markdown/)).toHaveValue("An unsent line comment.");
    await remark.getByRole("button", { name: "Reply" }).click();
    await see(statusOf(remark)).toHaveText("Reply added.");
    await see(remark.locator(".thread-comments").getByText("An unsent reply.")).toBeVisible();
    await see(remark.getByLabel("Reply")).toHaveValue("");
  });

  it("asks for the lines again when the head moves under an unfinished line comment", async () => {
    await pushBranch("relined", { "relined.txt": `${lines(8).join("\n")}\n` });
    const number = await openPull("relined", "Relined");
    await visit(page, `${stack.origin}/${handle}/${name}/pull/${number}/files`);
    const file = page.locator("section.file", { hasText: "relined.txt" });
    const drawn = file.locator("diffs-container");
    await see(drawn.getByText("const line8 = 8;")).toBeVisible({ timeout: 30_000 });
    await drawn.locator('[data-column-number="3"]').first().click();
    await see(file.getByLabel("Line", { exact: true })).toHaveValue("3");
    await file.getByLabel(/^Comment \(Markdown/).fill("About the third line.");
    await pushFile("relined", "later.txt");
    const moved = await headOf(number);
    const review = await reviewForm(page);
    await review.getByLabel(/^Review comment/).fill("A review meanwhile.");
    await review.getByRole("button", { name: "Submit review" }).click();
    await see(statusOf(review)).toHaveText("Review submitted.");
    await see(file.getByRole("alert")).toContainText(
      `The pull request moved to ${moved.slice(0, 7)}`,
    );
    await see(file.getByLabel("Line", { exact: true })).toHaveValue("");
    await see(file.getByLabel(/^Comment \(Markdown/)).toHaveValue("About the third line.");
    await accessible(page, "line comment on a moved head");
    await drawn.locator('[data-column-number="4"]').first().click();
    await see(file.getByLabel("Line", { exact: true })).toHaveValue("4");
    await see(file.getByRole("alert")).toHaveCount(0);
    await file.getByRole("button", { name: "Add comment" }).click();
    await see(statusOf(file).filter({ hasText: "Comment added." })).toBeVisible();
    const { comments } = await stack.rest<{ comments: { commit_id: string; line: number }[] }>(
      "GET",
      `/repos/${handle}/${name}/pulls/${number}/comments`,
    );
    expect(comments.map((c) => [c.commit_id, c.line])).toEqual([[moved, 4]]);
  });

  it("keeps line comments, refused or unsent, whose files a push takes out of the changes", async () => {
    await pushBranch("dropped", {
      "dropped.txt": `${lines(4).join("\n")}\n`,
      "drafted.txt": `${lines(3).join("\n")}\n`,
      "stays.txt": "stays\n",
    });
    const number = await openPull("dropped", "Dropped");
    await visit(page, `${stack.origin}/${handle}/${name}/pull/${number}/files`);
    const fileOf = (path: string) => page.locator("section.file", { hasText: path });
    await openLineComment(fileOf("drafted.txt"));
    await fileOf("drafted.txt")
      .getByLabel(/^Comment \(Markdown/)
      .fill("Not sent yet.");
    const dropped = fileOf("dropped.txt");
    await openLineComment(dropped);
    await dropped.getByLabel("Line", { exact: true }).fill("99");
    await dropped.getByLabel(/^Comment \(Markdown/).fill("About a line that goes.");
    await stack.git(["checkout", "-q", "dropped"], work);
    await stack.git(["rm", "-q", "dropped.txt", "drafted.txt"], work);
    await stack.git(["commit", "-q", "-m", "drop"], work);
    await stack.git(["push", "-q", remote, "dropped"], work);
    await dropped.getByRole("button", { name: "Add comment" }).click();
    await see(fileOf("dropped.txt")).toHaveCount(0);
    await see(fileOf("stays.txt")).toHaveCount(1);
    const refusal = page.getByRole("alert").filter({ hasText: "dropped.txt" });
    await see(refusal).toContainText("is kept here");
    await see(refusal.locator("..")).toBeFocused();
    await see(page.getByLabel("Your unsent comment on dropped.txt")).toHaveValue(
      "About a line that goes.",
    );
    await see(page.getByLabel("Your unsent comment on drafted.txt")).toHaveValue("Not sent yet.");
    await page.evaluate("scrollTo(0, 0)");
    await accessible(page, "line comments kept for removed files");
    await page.getByRole("button", { name: "Discard the comment on drafted.txt" }).click();
    await see(page.getByLabel("Your unsent comment on drafted.txt")).toHaveCount(0);
    await see(page.getByLabel("Your unsent comment on dropped.txt")).toHaveCount(1);
    await see(
      page.getByRole("button", { name: "Discard the comment on dropped.txt" }),
    ).toBeFocused();
  });

  it("keeps a refused line comment cleared once the page's scripts ran cleared when its file goes", async () => {
    await pushBranch("cleared", {
      "cleared.txt": `${lines(4).join("\n")}\n`,
      "stays-too.txt": "stays\n",
    });
    const number = await openPull("cleared", "Cleared");
    const early = await refusedBeforeScripts(number, "cleared.txt", "Refused, then cleared.");
    try {
      const file = early.locator("section.file", { hasText: "cleared.txt" });
      await file.getByLabel(/^Comment \(Markdown/).fill("");
      await stack.git(["checkout", "-q", "cleared"], work);
      await stack.git(["rm", "-q", "cleared.txt"], work);
      await stack.git(["commit", "-q", "-m", "drop cleared"], work);
      await stack.git(["push", "-q", remote, "cleared"], work);
      const review = await reviewForm(early);
      await review.getByLabel(/^Review comment/).fill("Meanwhile.");
      await review.getByRole("button", { name: "Submit review" }).click();
      await see(statusOf(review)).toHaveText("Review submitted.");
      await see(file).toHaveCount(0);
      await nextFrames(early);
      await see(early.getByLabel("Your unsent comment on cleared.txt")).toHaveCount(0);
    } finally {
      await early.close();
    }
  });

  it("explains a refused line comment again when paging brings its file back", async () => {
    await pushBranch("refused-paged", pagedFiles("a-refused.txt"));
    const number = await openPull("refused-paged", "Refused, paged");
    const early = await refusedBeforeScripts(number, "a-refused.txt", "About a missing line.");
    try {
      const file = early.locator("section.file", { hasText: "a-refused.txt" });
      const reason = await file.getByRole("alert").textContent();
      expect(reason).toBeTruthy();
      const pager = early.getByRole("navigation", { name: "Changed files pages" });
      await pager.getByRole("link", { name: "Next page" }).click();
      await see(early.getByLabel("Your unsent comment on a-refused.txt")).toHaveValue(
        "About a missing line.",
      );
      await pager.getByRole("link", { name: "First page" }).click();
      await see(file.getByLabel(/^Comment \(Markdown/)).toHaveValue("About a missing line.");
      await see(file.getByRole("alert")).toHaveText(reason ?? "");
      await file.getByLabel(/^Comment \(Markdown/).fill("About another line.");
      await see(file.getByRole("alert")).toHaveCount(0);
    } finally {
      await early.close();
    }
  });

  it("leaves focus where it was when paging the files lists a kept line comment", async () => {
    await pushBranch("paged-focus", pagedFiles("a-paged.txt"));
    const number = await openPull("paged-focus", "Paged focus");
    await visit(page, `${stack.origin}/${handle}/${name}/pull/${number}/files`);
    const file = page.locator("section.file", { hasText: "a-paged.txt" });
    await openLineComment(file);
    await file.getByLabel(/^Comment \(Markdown/).fill("Kept while paging.");
    const pager = page.getByRole("navigation", { name: "Changed files pages" });
    await pager.getByRole("link", { name: "Next page" }).focus();
    await page.keyboard.press("Enter");
    await see(page.getByLabel("Your unsent comment on a-paged.txt")).toHaveValue(
      "Kept while paging.",
    );
    await nextFrames(page);
    expect(await page.evaluate("document.activeElement?.tagName")).not.toBe("DIV");
  });

  it("leaves focus where it was when a file goes after focus left its line comment", async () => {
    await pushBranch("blurred", pagedFiles("a-blurred.txt"));
    const number = await openPull("blurred", "Blurred");
    await visit(page, `${stack.origin}/${handle}/${name}/pull/${number}/files`);
    const file = page.locator("section.file", { hasText: "a-blurred.txt" });
    await openLineComment(file);
    await file.getByLabel(/^Comment \(Markdown/).fill("Kept after a blur.");
    await page.evaluate("document.activeElement.blur()");
    const pager = page.getByRole("navigation", { name: "Changed files pages" });
    await pager.getByRole("link", { name: "Next page" }).dispatchEvent("click");
    await see(page.getByLabel("Your unsent comment on a-blurred.txt")).toHaveValue(
      "Kept after a blur.",
    );
    await nextFrames(page);
    expect(await page.evaluate("document.activeElement?.tagName")).toBe("BODY");
  });

  it("keeps the same text written again for other lines while the first comment sends", async () => {
    await pushBranch("resent", { "resent.txt": `${lines(8).join("\n")}\n` });
    const number = await openPull("resent", "Resent");
    await visit(page, `${stack.origin}/${handle}/${name}/pull/${number}/files`);
    const file = page.locator("section.file", { hasText: "resent.txt" });
    await openLineComment(file);
    await file.getByLabel("Line", { exact: true }).fill("3");
    const body = file.getByLabel(/^Comment \(Markdown/);
    await body.fill("The same words.");
    const held = await holdRoute(page, new RegExp(`/pull/${number}/files\\.data`));
    try {
      await file.getByRole("button", { name: "Add comment" }).click();
      await held.arrived;
      await body.fill("");
      await file.getByLabel("Line", { exact: true }).fill("5");
      await body.fill("The same words.");
    } finally {
      await held.release();
    }
    await see(statusOf(file).filter({ hasText: "Comment added." })).toBeVisible();
    await see(body).toHaveValue("The same words.");
    await see(file.getByLabel("Line", { exact: true })).toHaveValue("5");
    const { comments } = await stack.rest<{ comments: { line: number }[] }>(
      "GET",
      `/repos/${handle}/${name}/pulls/${number}/comments`,
    );
    expect(comments.map((c) => c.line)).toEqual([3]);
  });

  it("never offers a line comment sent from one pull request's files again after history moves between two", async () => {
    await pushBranch("history-a", { "history-a.txt": `${lines(4).join("\n")}\n` });
    await pushBranch("history-b", { "history-b.txt": `${lines(4).join("\n")}\n` });
    const first = await openPull("history-a", "History A");
    const second = await openPull("history-b", "History B");
    const filesOf = (number: number) => `${stack.origin}/${handle}/${name}/pull/${number}/files`;
    await visit(page, filesOf(second));
    const theirs = page.locator("section.file", { hasText: "history-b.txt" });
    await openLineComment(theirs);
    await theirs.getByLabel(/^Comment \(Markdown/).fill("Unsent on B.");
    await page.getByRole("link", { name: "Pull requests" }).click();
    await page.getByRole("link", { name: "History A", exact: true }).click();
    await page.getByRole("link", { name: "Files changed" }).click();
    await see(page).toHaveURL(filesOf(first));
    const ours = page.locator("section.file", { hasText: "history-a.txt" });
    await openLineComment(ours);
    await ours.getByLabel("Line", { exact: true }).fill("2");
    await ours.getByLabel(/^Comment \(Markdown/).fill("Sent from A.");
    const held = await holdRoute(page, new RegExp(`/pull/${first}/files\\.data`));
    const answered = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().includes(`/pull/${first}/files.data`),
    );
    try {
      await ours.getByRole("button", { name: "Add comment" }).click();
      await held.arrived;
      await page.evaluate("history.go(-3)");
      await see(page).toHaveURL(filesOf(second));
      await see(theirs).toBeVisible();
    } finally {
      await held.release();
    }
    await answered;
    await see(page.getByText("Sent from A.")).toHaveCount(0);
    await page.evaluate("history.go(3)");
    await see(page).toHaveURL(filesOf(first));
    await see(ours).toBeVisible();
    await see(page.getByText("Unsent on B.")).toHaveCount(0);
    await see(ours.getByLabel(/^Comment \(Markdown/)).toHaveValue("");
    const { comments } = await stack.rest<{ comments: { body: string }[] }>(
      "GET",
      `/repos/${handle}/${name}/pulls/${first}/comments`,
    );
    expect(comments.map((c) => c.body)).toEqual(["Sent from A."]);
  });

  it("names the gutter's button, which picks a line and drags out a range", async () => {
    await pushBranch("gutter", { "gutter.txt": `${lines(8).join("\n")}\n` });
    const number = await openPull("gutter", "Gutter");
    const files = `${stack.origin}/${handle}/${name}/pull/${number}/files`;
    await visit(page, files);
    const file = page.locator("section.file", { hasText: "gutter.txt" });
    const drawn = file.locator("diffs-container");
    const lineNumber = (n: number) => drawn.locator(`[data-column-number="${n}"]`).first();
    const button = drawn.getByRole("button", { name: "Comment on this line or selection" });
    const first = file.getByLabel("First line (for a range)");
    const last = file.getByLabel("Line", { exact: true });
    await see(drawn.getByText("const line8 = 8;")).toBeVisible({ timeout: 30_000 });
    await lineNumber(3).click();
    await see(last).toHaveValue("3");
    await see(first).toHaveValue("");
    await accessible(page, "a line picked with the mouse");
    await see(button).toBeVisible();
    await see(button).toHaveAttribute("tabindex", "-1");
    await visit(page, files);
    await see(drawn.getByText("const line8 = 8;")).toBeVisible({ timeout: 30_000 });
    await lineNumber(5).hover();
    await button.click();
    await see(last).toHaveValue("5");
    await see(first).toHaveValue("");
    await button.hover();
    await page.mouse.down();
    await lineNumber(7).hover();
    await page.mouse.up();
    await see(first).toHaveValue("5");
    await see(last).toHaveValue("7");
    // With a range picked the button sits at its end and picks the whole range, so its
    // name has to cover that as well as a single line.
    await accessible(page, "a range picked from the gutter's button");
    const lineToggle = file.getByRole("button", { name: /^Commenting on new lines 5–7/ });
    await see(lineToggle).toHaveAttribute("aria-expanded", "false");
    await see(first).toBeHidden();
    await see(last).toBeHidden();
    await lineToggle.click();
    await see(lineToggle).toHaveAttribute("aria-expanded", "true");
    await see(first).toBeVisible();
    await first.fill("");
    await last.fill("");
    await button.click();
    await see(first).toHaveValue("5");
    await see(last).toHaveValue("7");
  });

  it("keeps a line comment written before the page's scripts ran", async () => {
    const number = await openPull(await pushTopic(), "Early");
    const early = await page.context().newPage();
    let release = () => {};
    const scripts = new Promise<void>((resolve) => {
      release = resolve;
    });
    await early.route(/\.js(\?|$)/, async (route) => {
      await scripts;
      await route.continue();
    });
    try {
      await early.goto(`${stack.origin}/${handle}/${name}/pull/${number}/files`, {
        waitUntil: "commit",
      });
      const app = early.locator("section.file", { hasText: "src/app.ts" });
      await app.getByText("Comment on lines").click();
      await app.getByLabel("Line", { exact: true }).fill("3");
      const text = app.getByLabel(/^Comment \(Markdown/);
      await text.fill("Written before hydration");
      await see(app.locator(".line-fields-toggle")).toHaveCount(0);
      release();
      await see(app.getByRole("button", { name: /^Commenting on new line 3/ })).toBeVisible();
      await see(app.getByLabel("Line", { exact: true })).toHaveValue("3");
      await see(text).toHaveValue("Written before hydration");
    } finally {
      release();
      await early.close();
    }
  });

  it("shows the first file's changes and the composer without JavaScript", async () => {
    const number = await openPull(await pushTopic(), "Plain");
    const context = await page
      .context()
      .browser()
      ?.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState() });
    if (!context) throw new Error("no browser");
    try {
      const plain = await context.newPage();
      await plain.goto(`${stack.origin}/${handle}/${name}/pull/${number}/files`);
      const firstFile = plain.locator("section.file").first();
      await see(firstFile.locator(".plain-diff-line").first()).toBeVisible();
      await see(plain.getByText("Drawing changes")).toHaveCount(0);
      await see(plain.getByRole("navigation", { name: "Changed files" })).toBeVisible();
      const app = plain.locator("section.file", { hasText: "src/app.ts" });
      await app.getByText("Comment on lines").click();
      const lineField = app.getByLabel("Line", { exact: true });
      await app.getByLabel(/^Comment \(Markdown/).fill("Said without a script");
      await app.getByRole("button", { name: "Add comment" }).click();
      await see(lineField).toBeVisible();
      await see(plain).toHaveURL(new RegExp(`/pull/${number}/files$`));
      await lineField.fill("999");
      await app.getByRole("button", { name: "Add comment" }).click();
      await see(app.getByRole("alert")).toBeVisible();
      await see(app.getByLabel(/^Comment \(Markdown/)).toHaveValue("Said without a script");
      await see(lineField).toHaveValue("999");
      await lineField.fill("3");
      await app.getByRole("button", { name: "Add comment" }).click();
      await see(plain.locator(".thread", { hasText: "Said without a script" })).toBeVisible();
      await plain.goto(`${stack.origin}/${handle}/${name}/pull/${number}`);
      const composer = plain.getByRole("region", { name: "Add a comment" });
      await see(composer.getByLabel("Comment (Markdown)")).toBeVisible();
      await see(composer.getByRole("tab")).toHaveCount(0);
      await see(plain.getByRole("region", { name: "Merge readiness" })).toBeVisible();
    } finally {
      await context.close();
    }
  });

  it("draws every diagram on the page, a later one leaving the earlier ones", async () => {
    await pushBranch("diagrams", { "diagrams.txt": "x\n" });
    const number = await openPull("diagrams", "Diagrams", {
      body: "```mermaid\ngraph TD\n  Start --> Stop\n```\n",
    });
    await visit(page, `${stack.origin}/${handle}/${name}/pull/${number}`);
    const description = page.locator("section", { has: page.locator("#pull-description") });
    await see(description.locator("figure.mermaid img")).toHaveCount(1, { timeout: 30_000 });
    await page
      .getByLabel("Comment (Markdown)")
      .fill("```mermaid\ngraph LR\n  Here --> There\n```\n");
    await page.getByRole("button", { name: "Comment", exact: true }).click();
    const timeline = page.locator(".timeline");
    await see(timeline.locator("figure.mermaid img")).toHaveCount(1, { timeout: 30_000 });
    await see(description.locator("figure.mermaid img")).toHaveCount(1);
    await see(description.locator("figure.mermaid img")).toHaveAttribute("src", /Start/);
    await see(timeline.locator("figure.mermaid img")).toHaveAttribute("src", /There/);
  });

  it("requests a review and withdraws it, shows code owners, and a CODEOWNERS file's errors", async () => {
    const reviewer = await stack.rest<{ id: string }>("POST", "/admin/users", { handle: "cy" });
    expect(reviewer.id).toBeTruthy();
    await stack.rest("PUT", `/repos/${handle}/${name}/collaborators/cy`, { permission: "pull" });
    await visitTopicPull("Reviewed");
    await page.getByRole("link", { name: "Reviewers", exact: true }).click();
    await see(page.getByText("No review is requested.")).toBeVisible();
    await see(page.getByLabel(/^Teams of/)).toHaveCount(0);
    await page.getByLabel(/^Users or agents/).fill("@cy");
    await page.getByRole("button", { name: "Request", exact: true }).click();
    await see(statusOf(page)).toHaveText("Review requested.");
    await see(page.getByRole("list", { name: "Requested reviewers" })).toContainText("cy");
    await accessible(page, "requested reviewers");
    await page.getByRole("button", { name: "Withdraw cy's request" }).click();
    await see(statusOf(page)).toHaveText("Request withdrawn.");
    await see(page.getByText("No review is requested.")).toBeVisible();
    // Its code owners: worked out in the background, so pending or done (the base branch has no
    // CODEOWNERS file); the page says which, and never refreshes itself.
    await page.getByRole("link", { name: "Code owners", exact: true }).click();
    await see(page.getByRole("heading", { name: "Code owners", level: 2 })).toBeVisible();
    await see(page.getByText(/Being worked out|has no CODEOWNERS file/)).toBeVisible();
    await accessible(page, "code owners");
    await pushBranch("owners", { ".github/CODEOWNERS": "* @ada\n*.md not-an-owner\n" });
    await visit(page, `${stack.origin}/${handle}/${name}/blob/owners/.github/CODEOWNERS`);
    await see(page.getByRole("heading", { name: "CODEOWNERS errors" })).toBeVisible();
    await see(page.getByText("Line 2", { exact: true })).toBeVisible();
    await accessible(page, "a CODEOWNERS file's errors");
  });

  it("reaches a pull request's comment from what refers to another, scrolled to", async () => {
    // A long description: the comment starts well below the fold, so reaching it is scrolling.
    await pushBranch("referring", { "referring.txt": "x\n" });
    const number = await openPull("referring", "Referring", {
      body: Array.from({ length: 120 }, (_, i) => `Paragraph ${i + 1}.`).join("\n\n"),
    });
    const comment = await stack.rest<{ id: number }>(
      "POST",
      `/repos/${handle}/${name}/issues/${number}/comments`,
      { body: "see #1" },
    );
    await visit(page, `${stack.origin}/${handle}/${name}/issues/1/references`);
    await page.getByRole("link", { name: `${handle}/${name}#${number}` }).click();
    await see(page).toHaveURL(
      new RegExp(`/pull/${number}\\?comment=${comment.id}#comment-${comment.id}$`),
    );
    const linked = page.locator(`#comment-${comment.id} article.linked`);
    await see(linked).toContainText("see #1");
    await see(
      page.getByRole("region", { name: "Description" }).locator(".markdown p").last(),
    ).toHaveText("Paragraph 120.");
    await see(linked.locator("header")).toBeInViewport();
  });

  it("lists the required checks in the merge box, blocking and then passed, in every theme", async () => {
    await pushBranch("checked", { "checked.txt": "x\n" });
    const ruleset = await stack.rest<{ id: number }>("POST", `/repos/${handle}/${name}/rulesets`, {
      name: "main needs CI",
      enforcement: "active",
      target: "branch",
      conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
      rules: [
        {
          type: "required_status_checks",
          parameters: {
            required_status_checks: [
              { context: "ci/build" },
              { context: "lint" },
              { context: "docs" },
            ],
          },
        },
      ],
    });
    const number = await openPull("checked", "Checked");
    const { head } = await stack.rest<{ head: { sha: string } }>(
      "GET",
      `/repos/${handle}/${name}/pulls/${number}`,
    );
    const status = (context: string, state: string, target_url?: string) =>
      stack.rest("POST", `/repos/${handle}/${name}/statuses/${head.sha}`, {
        state,
        context,
        target_url,
      });
    await status("ci/build", "success", "https://ci.example/runs/1");
    await status("lint", "failure");

    await visit(page, `${stack.origin}/${handle}/${name}/pull/${number}`);
    const box = page.locator("section.merge-box .readiness-row", {
      has: page.locator(".required-checks"),
    });
    await see(box.getByRole("heading", { name: "Required checks" })).toBeVisible();
    await see(box).toContainText("2 required checks have not passed");
    await see(box.getByRole("listitem").filter({ hasText: "ci/build" })).toContainText("Passed");
    await see(box.getByRole("listitem").filter({ hasText: "lint" })).toContainText("Failing");
    await see(box.getByRole("listitem").filter({ hasText: "docs" })).toContainText("Expected");
    await see(box.getByRole("link", { name: /Details of ci\/build/ })).toHaveAttribute(
      "href",
      "https://ci.example/runs/1",
    );
    // The merge decides: a role that bypasses the ruleset may still merge.
    await see(page.getByRole("button", { name: "Merge pull request" })).toBeEnabled();
    await accessibleInEveryTheme(page, "merge box, required checks blocking");

    await status("lint", "success");
    await status("docs", "success");
    await visit(page, `${stack.origin}/${handle}/${name}/pull/${number}`);
    await see(box).toContainText("All required checks passed");
    await accessibleInEveryTheme(page, "merge box, required checks passed");
    // Gone again, so nothing after this needs its checks.
    const removed = await fetch(
      `${stack.origin}/api/repos/${handle}/${name}/rulesets/${ruleset.id}`,
      { method: "DELETE", headers: { Authorization: `Bearer ${stack.token}` } },
    );
    expect(removed.ok).toBe(true);
  });

  it("lays out the conversation, its list and its long names at 320 and 1280 pixels", async () => {
    const branch = `topic-with-a-long-name-${"and-more-".repeat(8)}end`;
    await pushBranch(branch, { "src/long.ts": "export const long = 1;\n" });
    const title = `Wraps ${"averylongwordwithoutanybreak".repeat(4)}`;
    const number = await openPull(branch, title, { body: "Its description." });
    for (const label of LAYOUT_LABELS)
      await stack.rest("POST", `/repos/${handle}/${name}/labels`, { name: label, color: "c5def5" });
    await stack.rest("POST", `/repos/${handle}/${name}/issues/${number}/labels`, {
      labels: LAYOUT_LABELS,
    });
    const head = await headOf(number);
    await stack.rest("POST", `/repos/${handle}/${name}/pulls/${number}/reviews`, {
      event: "COMMENT",
      body: "A look at it.",
      commit_id: head,
    });
    const reviewer = await stack.rest<{ id: string }>("POST", "/admin/users", { handle: "di" });
    const { token } = await stack.rest<{ token: string }>(
      "POST",
      `/admin/users/${reviewer.id}/tokens`,
      { type: "pat", scopes: [], expires_in_days: 1 },
    );
    await stack.rest("PUT", `/repos/${handle}/${name}/collaborators/di`, { permission: "pull" });
    const approval = await stack.rest<{ id: number }>(
      "POST",
      `/repos/${handle}/${name}/pulls/${number}/reviews`,
      { event: "APPROVE", commit_id: head },
      token,
    );
    const reason = `Stale${"unbrokenreason".repeat(70)}`;
    await stack.rest(
      "PUT",
      `/repos/${handle}/${name}/pulls/${number}/reviews/${approval.id}/dismissals`,
      { message: reason },
    );
    await pushBranch("closed-in-the-list", { "closed.txt": "x\n" });
    const closedTitle = "Closed in the list";
    const closed = await openPull("closed-in-the-list", closedTitle);
    await stack.rest("PATCH", `/repos/${handle}/${name}/pulls/${closed}`, { state: "closed" });
    const conversation = `${stack.origin}/${handle}/${name}/pull/${number}`;
    try {
      for (const width of [320, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        await visit(page, conversation);
        const main = page.getByRole("main");
        const heading = main.getByRole("heading", { level: 1 });
        await see(heading).toBeVisible();
        await see(heading).toContainText(title);
        const verdict = main.locator(".timeline .verdict").first();
        await see(verdict).toBeVisible();
        await see(verdict).toHaveText("Commented");
        const tabs = main.getByRole("navigation", { name: "Pull request" });
        await see(tabs.getByRole("link", { name: "Conversation" })).toHaveAttribute(
          "aria-current",
          "page",
        );
        for (const tab of await tabs.getByRole("link").all())
          await see(tab, `${await tab.textContent()} at ${width}px`).toBeInViewport({ ratio: 1 });
        expect(
          await tabs.evaluate((strip) => strip.scrollWidth <= strip.clientWidth),
          `pull request tabs at ${width}px`,
        ).toBe(true);
        const dismissed = main.locator(`#review-${approval.id} article`);
        await see(dismissed.getByText(reason)).toBeVisible();
        expect(
          await dismissed.evaluate((article) => article.scrollWidth <= article.clientWidth),
          `${width}px`,
        ).toBe(true);
        expect(await page.locator("html").evaluate((html) => html.scrollWidth), `${width}px`).toBe(
          width,
        );
        const shell = await page.locator("header.site .site-inner").boundingBox();
        const pageBox = await main.boundingBox();
        if (!shell || !pageBox) throw new Error("no shell");
        expect(
          [shell.x, shell.width].map(Math.round),
          `header and page columns at ${width}px`,
        ).toEqual([pageBox.x, pageBox.width].map(Math.round));
        const column = await page.locator(".subject-main").boundingBox();
        const side = await page.getByRole("complementary").boundingBox();
        if (!column || !side) throw new Error("no layout");
        if (width === 1280) expect(side.x).toBeGreaterThan(column.x + column.width);
        else expect(side.y).toBeGreaterThanOrEqual(column.y + column.height);
        expect(
          await composerActionsOutOfOrder(page, width === 1280 ? "right" : "left"),
          `composer actions at ${width}px`,
        ).toEqual([]);
        await visit(page, `${stack.origin}/${handle}/${name}/pulls`);
        const list = main.getByRole("list", { name: "Pull requests" });
        await see(list.getByRole("link", { name: title })).toBeVisible();
        const row = list
          .getByRole("listitem")
          .filter({ has: page.getByRole("link", { name: title }) });
        await see(row.locator(".label-chip")).toHaveCount(LAYOUT_LABELS.length);
        expect(await crowdedLabelChips(row), `${width}px`).toEqual([]);
        expect(await page.locator("html").evaluate((html) => html.scrollWidth), `${width}px`).toBe(
          width,
        );
        const filters = main.getByRole("navigation", { name: "Filter pull requests" });
        await see(filters.getByRole("link", { name: "Open" })).toHaveAttribute(
          "aria-current",
          "page",
        );
        await filters.getByRole("link", { name: "Closed" }).click();
        await see(page).toHaveURL(/\/pulls\?state=closed$/);
        await see(filters.getByRole("link", { name: "Closed" })).toHaveAttribute(
          "aria-current",
          "page",
        );
        await see(filters.getByRole("link", { name: "Open" })).not.toHaveAttribute("aria-current");
        await see(list.getByRole("link", { name: closedTitle })).toBeVisible();
        await see(list.getByRole("link", { name: title })).toHaveCount(0);
        expect(await page.locator("html").evaluate((html) => html.scrollWidth), `${width}px`).toBe(
          width,
        );
      }
      await accessible(page, "pull request list with long names");
      await page.setViewportSize({ width: 320, height: 900 });
      await visit(page, conversation);
      await page.locator("#comment-body").fill("Said on a phone.");
      await page.getByRole("button", { name: "Comment", exact: true }).click();
      await see(statusOf(page)).toHaveText("Comment added.");
      await see(page.locator(".timeline").getByText("Said on a phone.")).toBeVisible();
      await accessible(page, "pull request at 320 pixels");
    } finally {
      await page.setViewportSize({ width: 1280, height: 720 });
    }
  });

  it("lays out the files, checks, reviewers and code owners tabs at 320 and 1280 pixels", async () => {
    const long = `src/${"deeply-nested-folder-".repeat(4)}end/${"averylongfilename".repeat(5)}.ts`;
    await pushBranch("tabs-at-widths", {
      [long]: `export const wide = "${"x".repeat(400)}";\n`,
    });
    const number = await openPull("tabs-at-widths", "Tabs at widths");
    const pull = `${stack.origin}/${handle}/${name}/pull/${number}`;
    await pushBranch("owned-base", { ".github/CODEOWNERS": "* @ada\n" });
    await pushBranch("owned-head", { [long]: "owned\n" }, "owned-base");
    const ownedPull = await stack.rest<{ number: number }>(
      "POST",
      `/repos/${handle}/${name}/pulls`,
      {
        title: "Owned at widths",
        head: "owned-head",
        base: "owned-base",
      },
    );
    const owned = `${stack.origin}/${handle}/${name}/pull/${ownedPull.number}`;
    const worked = await eventually("the code owners of a pull request worked out", async () => {
      const view = await stack.rest<{ state: string }>(
        "GET",
        `/repos/${handle}/${name}/pulls/${ownedPull.number}/code-owners`,
      );
      return view.state === "pending" ? undefined : view.state;
    });
    expect(worked).toBe("complete");
    const widest = () => page.locator("html").evaluate((html) => html.scrollWidth);
    try {
      for (const width of [320, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        await visit(page, `${pull}/files`);
        const main = page.getByRole("main");
        await see(main.getByText("1 file changed")).toBeVisible();
        const changes = main.getByRole("region", { name: `Changes to ${long}` });
        await see(changes).toHaveAttribute("tabindex", "0");
        await see(changes.locator("diffs-container")).toBeVisible({ timeout: 30_000 });
        expect(await widest(), `files at ${width}px`).toBe(width);
        const lines = page.getByRole("region", { name: `Changed lines of ${long}` });
        await see(lines).toHaveAttribute("tabindex", "0");
        expect(
          await lines.evaluate((code) => code.scrollWidth > code.clientWidth),
          `the long line overflows its column at ${width}px`,
        ).toBe(true);
        await lines.focus();
        type Scrolled = { scrolled?: Promise<number> };
        await lines.evaluate((code) => {
          (globalThis as Scrolled).scrolled = new Promise((resolve) =>
            code.addEventListener("scroll", () => resolve(code.scrollLeft), { once: true }),
          );
        });
        await page.keyboard.press("ArrowRight");
        expect(await page.evaluate(() => (globalThis as Scrolled).scrolled)).toBeGreaterThan(0);
        const layout = main.getByRole("navigation", { name: "Layout" });
        await see(layout.getByRole("link", { name: "Unified" })).toHaveAttribute(
          "aria-current",
          "page",
        );
        if (width === 1280) {
          const tree = main.getByRole("navigation", { name: "Changed files" });
          const names = ["averylongfilename".repeat(5), "界".repeat(12), `${"\t".repeat(7)}x`];
          await tree
            .locator("ul.file-tree")
            .first()
            .evaluate((list, deep) => {
              const row = (name: string) => {
                const cut = Math.max(0, [...name].length - 8);
                const part = (text: string) => text.replaceAll("\t", "&#9;");
                return (
                  '<li class="file-tree-file" data-deep><a href="#file-0"><span class="file-tree-name">' +
                  `<span class="file-tree-name-start">${part([...name].slice(0, cut).join(""))}</span>` +
                  `<span class="file-tree-name-end">${part([...name].slice(cut).join(""))}</span></span></a>` +
                  '<span class="file-tree-facts"><span class="file-status" data-status="modified" data-brief="true">M</span>' +
                  '<span class="diffstat"><span class="added">+1,000</span> <span class="removed">−1,000</span></span>' +
                  '<label class="viewed-mark"><input type="checkbox"><span class="viewed-mark-text">Viewed</span></label></span></li>'
                );
              };
              const nested = (depth: number): string =>
                depth === 0
                  ? deep.map(row).join("")
                  : `<li><details open class="disclosure"><summary>d${depth}</summary><ul class="file-tree">${nested(depth - 1)}<li class="file-tree-file"><a href="#file-0">sibling</a></li></ul></details></li>`;
              list.insertAdjacentHTML("beforeend", nested(4));
            }, names);
          const rows = tree.locator("li[data-deep]");
          await see(rows).toHaveCount(names.length);
          const crowded = await rows.evaluateAll((items) =>
            items.flatMap((item, at) => {
              type Box = { left: number; right: number; top: number; bottom: number };
              type Node = { querySelector(selector: string): Node; getBoundingClientRect(): Box };
              const row = item as unknown as Node;
              const [bounds, link, ending, facts] = [
                row,
                row.querySelector("a"),
                row.querySelector(".file-tree-name-end"),
                row.querySelector(".file-tree-facts"),
              ].map((node) => node.getBoundingClientRect()) as [Box, Box, Box, Box];
              const beside = facts.top < link.bottom && link.top < facts.bottom;
              return [
                ...(beside && facts.left < link.right
                  ? [`row ${at + 1}: the name under its counts`]
                  : []),
                ...(ending.right > link.right + 1 || ending.right <= link.left
                  ? [`row ${at + 1}: the name's ending out of sight`]
                  : []),
                ...(facts.right > bounds.right + 1 || facts.left < bounds.left
                  ? [`row ${at + 1}: the counts outside the row`]
                  : []),
              ];
            }),
          );
          expect(crowded).toEqual([]);
          const wide = await rows.nth(1).evaluate((item) => {
            type Box = { left: number; right: number; width: number };
            type Node = {
              style: { width: string };
              querySelector(selector: string): { getBoundingClientRect(): Box };
            };
            const row = item as unknown as Node;
            row.style.width = "6rem";
            const [ending, link] = [
              row.querySelector(".file-tree-name-end"),
              row.querySelector("a"),
            ].map((node) => node.getBoundingClientRect()) as [Box, Box];
            return { wider: ending.width > link.width, past: ending.right - link.right };
          });
          expect(wide.wider, "the wide name's ending is wider than its link").toBe(true);
          expect(wide.past, "the wide name's ending ends where its link does").toBeLessThanOrEqual(
            1,
          );
          expect(await widest(), "files with a deep tree at 1280px").toBe(width);
          await tree
            .locator("ul.file-tree")
            .first()
            .evaluate((list) => list.lastElementChild?.remove());
          await see(rows).toHaveCount(0);
          const rightOf = async (box: Promise<{ x: number; width: number } | null>) => {
            const at = await box;
            return at === null ? Number.NaN : at.x + at.width;
          };
          expect(
            await rightOf(layout.boundingBox()),
            "the layout control ends where the files do",
          ).toBeCloseTo(await rightOf(main.locator("section.file").first().boundingBox()), 0);
        }
        await main.getByRole("navigation", { name: "Changed files" }).getByRole("link").click();
        await see(page).toHaveURL(/#file-0$/);
        await layout.getByRole("link", { name: "Split" }).click();
        await see(page).toHaveURL(/[?&]style=split/);
        await see(changes.locator("diffs-container")).toBeVisible({ timeout: 30_000 });
        await see(page.getByRole("region", { name: `New lines of ${long}` })).toHaveAttribute(
          "tabindex",
          "0",
        );
        expect(await widest(), `split files at ${width}px`).toBe(width);
        await see(main.getByRole("button", { name: "Submit review" })).toBeVisible();

        await visit(page, `${pull}/checks`);
        await see(main.getByRole("heading", { name: "Check runs" })).toBeVisible();
        expect(await widest(), `checks at ${width}px`).toBe(width);

        await visit(page, `${pull}/reviewers`);
        await see(main.getByRole("region", { name: "Requested reviews" })).toBeVisible();
        await see(main.getByRole("button", { name: "Request", exact: true })).toBeVisible();
        expect(await widest(), `reviewers at ${width}px`).toBe(width);

        await visit(page, `${owned}/code-owners`);
        const rules = main.getByRole("region", { name: "Code owner rules" });
        await see(rules.getByText(long)).toBeVisible();
        await rules.focus();
        await see(rules).toBeFocused();
        expect(await widest(), `code owners at ${width}px`).toBe(width);
      }
      const short = "em";
      const longest = `r${"x".repeat(37)}z`;
      for (const reviewer of [short, longest]) {
        await stack.rest("POST", "/admin/users", { handle: reviewer });
        await stack.rest("PUT", `/repos/${handle}/${name}/collaborators/${reviewer}`, {
          permission: "pull",
        });
      }
      await page.setViewportSize({ width: 320, height: 900 });
      await visit(page, `${pull}/conflicts`);
      await see(page.getByText(/^No conflicts: the head merges cleanly/)).toBeVisible();
      expect(await widest(), "conflicts at 320px").toBe(320);
      await visit(page, `${pull}/reviewers`);
      await page.getByLabel(/^Users or agents/).fill(`@${short}, @${longest}`);
      await page.getByRole("button", { name: "Request", exact: true }).click();
      const requestedStatus = statusOf(page.getByRole("main"));
      await see(requestedStatus).toBeVisible();
      await see(requestedStatus).toHaveText("Review requested.");
      const requested = page.getByRole("list", { name: "Requested reviewers" });
      await see(requested.getByText("Awaiting review").first()).toBeVisible();
      await see(page.getByRole("button", { name: `Withdraw ${short}'s request` })).toBeVisible();
      await see(page.getByRole("button", { name: `Withdraw ${longest}'s request` })).toBeVisible();
      expect(await widest(), "a requested reviewer at 320px").toBe(320);
      await accessible(page, "reviewers at 320 pixels");
    } finally {
      await page.setViewportSize({ width: 1280, height: 720 });
    }
  });

  it("previews a stack, starts the reviewed land and shows progress", async () => {
    const path = `/repos/${handle}/${name}/pulls`;
    await pushBranch("stack-base", { "base.txt": "base\n" });
    await pushBranch("stack-top", { "top.txt": "top\n" }, "stack-base");
    const bottom = await stack.rest<{ number: number }>("POST", path, {
      title: "Draft base",
      head: "stack-base",
      base: "main",
      draft: true,
    });
    const top = await stack.rest<{ number: number }>("POST", path, {
      title: "Next layer",
      head: "stack-top",
      base: "stack-base",
      draft: true,
    });
    await visit(page, `${stack.origin}/${handle}/${name}/pull/${top.number}`);
    await page.getByRole("link", { name: "Check readiness" }).click();
    const panel = page.getByRole("region", { name: "Stack landing" });
    const status = panel.getByRole("status", { name: "Stack landing status" });
    await see(status).toBeEmpty();
    await panel.getByRole("button", { name: "Preview stack" }).click();
    await see(panel).toContainText(await headOf(top.number));
    await see(panel).toBeFocused();
    await see(status).toContainText("Preview updated");
    const start = panel.getByRole("button", { name: "Land stack" });
    await pushFile("stack-top", "changed.txt");
    await start.click();
    await see(status).toContainText("The stack changed.");
    await see(panel.locator(".message")).toContainText("The stack changed.");
    await see(panel).toBeFocused();
    await see(start).toHaveCount(0);
    await panel.getByRole("button", { name: "Preview stack" }).click();
    await see(panel).toContainText(await headOf(top.number));
    await panel.getByLabel("Merge method").selectOption("squash");
    await panel.getByLabel("Last layer to merge").selectOption(String(bottom.number));
    await see(start).toHaveCount(0);
    await panel.getByRole("button", { name: "Update preview" }).click();
    await see(panel).toContainText("will be retargeted and rebased only");
    await see(panel).toContainText(await headOf(bottom.number));
    await panel.getByText("Planned steps", { exact: false }).click();
    await see(panel).toContainText(`Rebase #${top.number}`);
    await page.setViewportSize({ width: 320, height: 900 });
    try {
      expect(await page.locator("html").evaluate((html) => html.scrollWidth)).toBe(320);
      await accessible(page, "stack preview");
    } finally {
      await page.setViewportSize({ width: 1280, height: 720 });
    }
    await start.click();
    await see(panel).toContainText(/Land (running|paused)/);
    await see(panel).toContainText(`Verify head #${bottom.number}`);
    const progress = await stack.rest<{ merge_method: string; layers: number[] }>(
      "GET",
      `${path}/${top.number}/stack/land`,
    );
    expect(progress).toMatchObject({ merge_method: "squash", layers: [bottom.number] });
    await accessible(page, "stack progress");
    await panel.getByRole("button", { name: "Abort" }).click();
    await see(panel.getByText("Land aborted", { exact: true })).toBeVisible();

    await panel.getByRole("button", { name: "Preview stack" }).click();
    await start.click();
    await see(panel.getByText("Land paused", { exact: true })).toBeVisible();
    await see(panel).toContainText(`Verify head #${bottom.number}`);
    const plain = `${stack.origin}/${handle}/${name}/pull/${bottom.number}`;
    await visit(page, plain);
    await page.getByRole("button", { name: "Ready for review" }).click();
    await see(visiblePullState(page)).toHaveText("Open");
    await see(page.getByText("No conflicts with the base branch.")).toBeVisible({
      timeout: 30_000,
    });
    await panel.getByRole("button", { name: "Resume" }).click();
    await see(visiblePullState(page)).toHaveText("Merged", { timeout: 30_000 });
    await see(panel).toBeFocused();
    await see(panel).toContainText(`Merged 1 of 2 · #${bottom.number}`);
    await see(page).toHaveURL(plain);
    await reload(page);
    await see(panel).toContainText(`Merged 1 of 2 · #${bottom.number}`);
    await see(panel.getByRole("button", { name: "Abort" })).toBeVisible();
    await see(status).toBeEmpty();
  });

  it("never had a script, style or image refused by the policy on any page", () => {
    expect(stack.refused).toEqual([]);
  });
});
