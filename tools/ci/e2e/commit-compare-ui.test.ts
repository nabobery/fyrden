// A commit's page and the compare page in a real browser against both Workers:
// from the history to a commit, its parent and its files; comparing a branch
// whose name holds a slash, with and without script; every state a comparison
// can be in; opening a pull request from one; and hostile file names and lines
// staying inert. A commit, a comparison, nothing to compare and a fork's
// branch are checked with axe in every colour scheme; a commit, a comparison
// and the bare compare page at 320, 390 and 1440 px for overflow. Needs
// `pnpm --filter @fyrden/web build` first (turbo does it).
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accessibleInEveryTheme, see, startWebStack, visit, type WebStack } from "./web-stack.js";

let stack: WebStack;
let page: Page;
const handle = "ada";
const name = "compare";
const REPO = `/${handle}/${name}`;
const HOSTILE_FILE = "<img src=x onerror=window.pwned=1>.md";
let work = "";
let remote = "";

async function inert(on: Page = page): Promise<void> {
  expect(await on.evaluate(() => (globalThis as { pwned?: unknown }).pwned)).toBeUndefined();
}

async function commitFiles(message: string, files: Record<string, string>): Promise<string> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(work, path)), { recursive: true });
    await writeFile(join(work, path), content);
  }
  await stack.git(["add", "-A"], work);
  await stack.git(["commit", "-q", "-m", message], work);
  return (await stack.git(["rev-parse", "HEAD"], work)).trim();
}

let root = "";
let topic = "";

beforeAll(async () => {
  stack = await startWebStack(handle, { rateLimits: { RATE_LIMIT_EXPENSIVE: 1_000 } });
  page = stack.page;
  await stack.rest("POST", "/user/repos", { name });
  const { token } = await stack.rest<{ token: string }>("POST", "/user/git-tokens", {});
  remote = `http://x-access-token:${token}@127.0.0.1:${stack.port}${REPO}.git`;
  work = join(stack.scratch, "work");
  await stack.git(["init", "-q", "-b", "main", work], stack.scratch);
  root = await commitFiles("First\n\nThe start of it.", {
    "README.md": "# Compare\n",
    "src/app.ts": "const a = 1;\nconst b = 2;\nconst c = 3;\n",
  });
  await stack.git(["branch", "old"], work);
  await stack.git(["checkout", "-q", "-b", "topic/next"], work);
  topic = await commitFiles(`Change app <script>window.pwned=2</script>`, {
    "src/app.ts": 'const a = 1;\nconst html = "<script>window.pwned=3</script>";\nconst c = 3;\n',
    [HOSTILE_FILE]: "<svg onload=window.pwned=4>\n",
  });
  await stack.git(["checkout", "-q", "main"], work);
  await commitFiles("Main moves on", { "NOTES.md": "notes\n" });
  await stack.git(["checkout", "-q", "--orphan", "island"], work);
  await stack.git(["rm", "-q", "-rf", "."], work);
  await commitFiles("An island", { "island.txt": "alone\n" });
  await stack.git(["push", "-q", remote, "main", "old", "topic/next", "island"], work);
}, 240_000);

afterAll(async () => {
  await stack?.stop();
});

async function fitsAt(at: string): Promise<void> {
  const before = page.viewportSize();
  try {
    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await visit(page, `${stack.origin}${at}`);
      const widest = await page.locator("html").evaluate((html) => html.scrollWidth);
      expect(widest, `${at} at ${width}px`).toBeLessThanOrEqual(width);
    }
  } finally {
    if (before) await page.setViewportSize(before);
  }
}

const picker = () => page.locator("form.compare-picker");

describe("a commit's page", () => {
  it("opens from the history and shows the commit, its parent and its changes", async () => {
    await visit(page, `${stack.origin}${REPO}/commits/topic%2Fnext`);
    await page
      .getByRole("list", { name: "Commits" })
      .getByRole("link", { name: /^Change app .*, commit [0-9a-f]{7}$/ })
      .click();
    await see(page).toHaveURL(`${stack.origin}${REPO}/commit/${topic}`);
    await see(page.getByRole("heading", { level: 2 })).toHaveText(
      "Change app <script>window.pwned=2</script>",
    );
    await see(page.locator(".commit-full-sha")).toHaveText(topic);
    await see(page.getByRole("button", { name: "Copy SHA" })).toBeVisible();
    await see(page.getByRole("region", { name: "Changes to src/app.ts" })).toContainText(
      'const html = "<script>window.pwned=3</script>";',
    );
    await see(page.getByRole("heading", { name: HOSTILE_FILE })).toBeVisible();
    await see(page.getByText("Drawing changes")).toHaveCount(0);
    await inert();
    await accessibleInEveryTheme(page, "a commit");

    await page.getByRole("link", { name: root.slice(0, 7) }).click();
    await see(page).toHaveURL(`${stack.origin}${REPO}/commit/${root}`);
    await see(page.getByText("None: the first commit")).toBeVisible();
    await see(page.getByText("The first commit: every file it holds is added.")).toBeVisible();
    await see(page.getByText("The start of it.")).toBeVisible();
    await page.getByRole("link", { name: "Browse files" }).click();
    await see(page).toHaveURL(`${stack.origin}${REPO}/tree/${root}`);
  });

  it("draws its changes without script, and fits narrow and wide screens", async () => {
    await stack.withoutScript(async (plain) => {
      await plain.goto(`${stack.origin}${REPO}/commit/${topic}`);
      await see(plain.locator("table.changed-diff tr[data-kind='add']").first()).toBeVisible();
      await see(plain.getByText("Drawing changes")).toHaveCount(0);
      await see(plain.getByRole("button", { name: "Copy SHA" })).toHaveCount(0);
      await inert(plain);
    });
    await fitsAt(`${REPO}/commit/${topic}`);
  });

  it("answers 404 for a commit the repository doesn't have", async () => {
    const res = await page.request.get(`${stack.origin}${REPO}/commit/${"0".repeat(40)}`);
    expect(res.status()).toBe(404);
  });
});

describe("the compare page", () => {
  it("compares a branch with a slash in its name and opens a pull request from it", async () => {
    await visit(page, `${stack.origin}${REPO}/pulls`);
    await page.getByRole("link", { name: "New pull request" }).click();
    await see(page).toHaveURL(`${stack.origin}${REPO}/compare`);
    await see(picker().getByLabel("Base", { exact: true })).toHaveValue("main");
    await picker().getByLabel("Head", { exact: true }).fill("topic/next");
    await picker().getByRole("button", { name: "Compare" }).click();
    await see(page).toHaveURL(`${stack.origin}${REPO}/compare/main...topic%2Fnext`);
    await see(page.locator(".compare-status")).toHaveText(
      /The head is 1 commit ahead of and 1 commit behind the base\. They last shared [0-9a-f]{7}\./,
    );
    await see(page.getByRole("list", { name: "Commits in the head" })).toContainText("Change app");
    await see(page.getByRole("region", { name: "Changes to src/app.ts" })).toBeVisible();
    await see(page.getByLabel("Head branch (with the changes)")).toHaveValue("topic/next");
    await see(page.getByLabel("Title")).toHaveValue("Change app <script>window.pwned=2</script>");
    await inert();
    await accessibleInEveryTheme(page, "a comparison");
    await page.getByRole("button", { name: "Open pull request" }).click();
    await see(page).toHaveURL(new RegExp(`^${stack.origin}${REPO}/pull/\\d+$`));
    await see(page.getByRole("heading", { level: 1 })).toContainText("Change app");
    await inert();
  });

  it("says why there is nothing to compare, and offers no pull request then", async () => {
    for (const [spec, text] of [
      ["main...main", "The base and the head are the same commit."],
      ["main...old", "The head is 1 commit behind the base, with nothing the base lacks."],
      ["main...island", "share no history"],
    ] as const) {
      await visit(page, `${stack.origin}${REPO}/compare/${spec}`);
      await see(page.locator(".compare-status")).toContainText("Nothing to compare.");
      await see(page.locator(".compare-status")).toContainText(text);
      await see(page.getByRole("button", { name: "Open pull request" })).toHaveCount(0);
    }
    await accessibleInEveryTheme(page, "nothing to compare");
  });

  it("names a ref it can't find, and keeps a fork's branch for the pull request", async () => {
    const missing = await page.request.get(`${stack.origin}${REPO}/compare/main...nope`);
    expect(missing.status()).toBe(404);
    await visit(page, `${stack.origin}${REPO}/compare/main...nope`);
    await see(page.locator(".message")).toContainText("nope");
    await see(picker().getByLabel("Head", { exact: true })).toHaveValue("nope");
    await visit(page, `${stack.origin}${REPO}/compare/main...bob:topic`);
    await see(page.getByText("names a branch of a fork")).toBeVisible();
    await see(page.getByLabel("Head branch (with the changes)")).toHaveValue("bob:topic");
    await accessibleInEveryTheme(page, "a fork's branch to compare");
  });

  it("compares without script, and fits narrow and wide screens", async () => {
    await stack.withoutScript(async (plain) => {
      await plain.goto(`${stack.origin}${REPO}/compare`);
      const form = plain.locator("form.compare-picker");
      await form.getByLabel("Head", { exact: true }).fill("topic/next");
      await form.getByRole("button", { name: "Compare" }).click();
      await see(plain).toHaveURL(`${stack.origin}${REPO}/compare/main...topic%2Fnext`);
      await see(plain.locator("table.changed-diff").first()).toBeVisible();
      await inert(plain);
    });
    await fitsAt(`${REPO}/compare/main...topic%2Fnext`);
    await fitsAt(`${REPO}/compare`);
  });
});
