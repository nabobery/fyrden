// The web UI in a real browser (Chromium through Playwright) against both
// Workers under one wrangler dev (the real service binding): a person signs
// in, creates a repository, adds a README (GitHub-flavored Markdown with a
// Mermaid diagram) and sees it rendered, sees the commit signed and
// verified, copies the clone URL, edits the README into hostile Markdown that
// stays inert, follows its relative link, downloads an archive, opens a file
// whose name ends in `.data`, creates a git token and an agent; no form takes
// a post from another origin and no page's data is cached. Every
// page it visits is checked with axe for WCAG 2.x A and AA. Needs `pnpm
// --filter @fyrden/web build` first (turbo does it).
import { createHmac, randomBytes } from "node:crypto";
import { generateToken, mentionsToken, secureRandomBytes } from "@fyrden/domain";
import type { Locator, Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FJORD } from "../../../apps/web/app/lib/fjord.js";
import { runSmoke, webChecks } from "../src/smoke.ts";
import {
  accessibleInEveryTheme,
  accessible as axe,
  FILE_VIEW_SETTLED_MS,
  inViewport,
  reload,
  see,
  settledFileView,
  shownSecrets,
  startWebStack,
  statusOf,
  visit,
  type WebStack,
} from "./web-stack.js";

function rgbOf(hex: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

let stack: WebStack | undefined;
let page: Page;
// localhost: a secure context, so the browser keeps the __Host- session cookie over http.
let origin = "";
let token = "";

const accountMenu = (on: Page = page) => on.locator("header.site details.account-menu");
/** A colour scheme button, found by CSS: closed, the account menu keeps it out of the accessibility tree. */
const schemeButton = (name: string, on: Page = page) =>
  on.locator(`form[action="/appearance"] button[name="mode"][value="${name.toLowerCase()}"]`);

async function openAccountMenu(on: Page = page): Promise<Locator> {
  const menu = accountMenu(on);
  if ((await menu.getAttribute("open")) === null) await menu.locator("summary").click();
  await see(menu).toHaveAttribute("open", "");
  return menu;
}

async function pickScheme(name: "System" | "Light" | "Dark"): Promise<void> {
  // Its own post's answer, not one of an earlier pick still on its way.
  const kept = page.waitForResponse(
    (res) =>
      new URL(res.url()).pathname === "/appearance" &&
      new URLSearchParams(res.request().postData() ?? "").get("mode") === name.toLowerCase(),
  );
  await openAccountMenu();
  await schemeButton(name).click();
  await kept;
}

const accessible = (name: string) => axe(page, name);
const GIT_TOKEN = /^fyrden_git_/;
const agentRow = (handle: string) =>
  page
    .getByRole("list", { name: "Agents", exact: true })
    .getByRole("listitem")
    .filter({ has: page.locator(".identity-handle", { hasText: handle }) });

const gapAboveFileList = (toolbar: string) =>
  page.locator(toolbar).evaluate((bar) => {
    const list = bar.ownerDocument.querySelector(".ruled-list");
    if (!list) throw new Error("no file list");
    const bottom = Math.max(
      ...Array.from(
        bar.children,
        (child: { getBoundingClientRect(): { bottom: number } }) =>
          child.getBoundingClientRect().bottom,
      ),
    );
    return list.getBoundingClientRect().top - bottom;
  });

beforeAll(async () => {
  // Signed in by the first test, through the sign-in page.
  stack = await startWebStack("ada", {
    signIn: false,
    permissions: ["clipboard-read", "clipboard-write"],
  });
  ({ page, origin, token } = stack);
}, 180_000);

afterAll(async () => {
  await stack?.stop();
  // Neither Worker logs a token (wrangler's own access log lines aside),
  // lines written late, after the test that caused them, included.
  const told = stack?.workerLines().filter(mentionsToken) ?? [];
  expect(told.length, "Worker lines that mention a token").toBe(0);
});

describe("fyrden-web and fyrden-api running together", () => {
  it("serves the page and health check through the API service binding", async () => {
    const results = await runSmoke(webChecks(`${origin}/`));
    expect(results.filter((r) => !r.ok)).toEqual([]);
  });

  it("never logs a token from a URL React Router cannot match", async () => {
    const live = stack as WebStack;
    const token = generateToken("pat", secureRandomBytes);
    const before = live.output().length;
    const res = await fetch(`${origin}/no/such/page/${token}`);
    expect(res.status).toBe(404);
    await res.text();
    // This request's own error line: proves the log was written before checking it.
    await live.waitForLine(/"msg":"web server error".*no\/such\/page/, before);
    const written = live.workerLines(before);
    expect(written.filter(mentionsToken).length, "lines that mention a token").toBe(0);
  });
});

describe("the web UI", () => {
  it("signs a person in and shows their repositories", async () => {
    await page.goto(`${origin}/`);
    await accessible("landing");
    await page.getByRole("link", { name: "Sign in" }).first().click();
    await accessible("sign-in");
    await page.getByLabel(/personal access token/i).fill(token);
    await page.getByRole("button", { name: "Sign in with the token" }).click();
    await page.getByRole("button", { name: "Not now" }).click();
    await see(page).toHaveURL(`${origin}/`);
    await see(page.getByRole("heading", { name: "Your repositories" })).toBeVisible();
    await page.locator("html[data-hydrated]").waitFor({ state: "attached" });
    await accessible("home");
  });

  it("creates a repository, adds a README and renders it with its diagram", async () => {
    await page.getByRole("link", { name: "New repository" }).click();
    const dialog = page.getByRole("dialog", { name: "New repository" });
    await see(dialog).toBeVisible();
    await see(dialog.getByLabel("Name")).toBeFocused();
    await accessible("new repository dialog");
    await dialog.getByLabel("Name").fill("demo");
    await dialog.getByLabel("Description (optional)").fill("A demonstration");
    await dialog.getByRole("button", { name: "Create" }).click();
    await see(page).toHaveURL(`${origin}/ada/demo`);
    await see(
      page.getByRole("heading", { level: 2, name: "This repository has no branches" }),
    ).toBeVisible();
    await accessible("empty repository");
    await page.setViewportSize({ width: 320, height: 800 });
    await page.locator(".repo-empty").evaluate(
      (section, branch) => {
        type Node = {
          replaceChildren(...nodes: (Node | string)[]): void;
          append(node: Node): void;
        };
        const { document } = globalThis as unknown as {
          document: { createElement(tag: string): Node & { textContent: string } };
        };
        const code = () => {
          const element = document.createElement("code");
          element.textContent = branch;
          return element;
        };
        const there = section as unknown as Node & { querySelector(s: string): Node };
        there.querySelector("h2").replaceChildren("The default branch ", code(), " has no commits");
        const link = document.createElement("a");
        link.append(code());
        there
          .querySelector("p")
          .replaceChildren("Other branches have commits, such as ", link, ".");
      },
      `release/${"b".repeat(120)}`,
    );
    expect(await page.locator("html").evaluate((html) => html.scrollWidth), "320px").toBe(320);
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.getByRole("link", { name: "Add a file" }).click();
    await page.getByLabel("File name").fill("README.md");
    await page
      .getByLabel("Content")
      .fill("# Demo\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```mermaid\ngraph TD; A-->B\n```\n");
    await accessible("editor");
    await page.getByRole("button", { name: "Commit" }).click();
    await see(page).toHaveURL(/\/ada\/demo\/blob\//);
    await visit(page, `${origin}/ada/demo`);
    await see(page.getByRole("heading", { name: "Demo", exact: true })).toBeVisible();
    await see(page.locator(".markdown table")).toBeVisible();
    await see(page.locator(".markdown thead th").first()).toHaveCSS("text-transform", "none");
    await see(page.locator("figure.mermaid img")).toBeVisible({ timeout: 20_000 });
    expect(await gapAboveFileList(".repo-toolbar")).toBe(14);
    await accessible("repository with README");
    await page.locator(".code-menu summary").click();
    await page.getByRole("button", { name: "Copy clone URL" }).click();
    expect(
      await page.evaluate(() =>
        (
          navigator as unknown as { clipboard: { readText(): Promise<string> } }
        ).clipboard.readText(),
      ),
    ).toBe(`${origin}/ada/demo.git`);
  });

  it("lists the commit, signed and verified", async () => {
    await page.getByRole("link", { name: "Commits" }).click();
    await see(page.getByText("Add README.md")).toBeVisible();
    await see(page.getByText("Verified")).toBeVisible();
    await accessible("commits");
  });

  it("edits a file into hostile Markdown that stays inert, and follows its relative link", async () => {
    await visit(page, `${origin}/ada/demo/edit/main/?new=1`);
    await page.getByLabel("File name").fill("docs/guide.md");
    await page.getByLabel("Content").fill("# Guide\n");
    await page.getByRole("button", { name: "Commit" }).click();
    await see(page).toHaveURL(/\/ada\/demo\/blob\/main\/docs\/guide\.md$/);
    await accessible("file");
    await page.goto(`${origin}/ada/demo/tree/main/docs`);
    await see(page.getByRole("link", { name: "guide.md" })).toBeVisible();
    expect(await gapAboveFileList(".code-toolbar")).toBe(14);
    await accessible("directory");
    await visit(page, `${origin}/ada/demo/blob/main/README.md`);
    await page.getByRole("link", { name: "Edit" }).click();
    await accessible("editor, an existing file");
    await page.getByLabel("Content").fill(
      [
        "# Demo",
        "",
        "[Guide](docs/guide.md) [Bad](javascript:window.pwned=1)",
        "",
        '<img src=x onerror="window.pwned=2"><script>window.pwned=3</script>',
        "",
        "```mermaid",
        'graph TD; A["<img src=x onerror=window.pwned=4>"]-->B',
        'click A "javascript:window.pwned=5"',
        "```",
        "",
        // A diagram's own settings may not turn HTML labels back on.
        "```mermaid",
        '%%{init: {"htmlLabels": true, "flowchart": {"htmlLabels": true}}}%%',
        'graph TD; C["<img src=x onerror=window.pwned=6>"]-->D',
        "```",
        "",
        "```mermaid",
        "---",
        "config:",
        "  htmlLabels: true",
        "  flowchart:",
        "    htmlLabels: true",
        "---",
        'graph TD; E["<img src=x onerror=window.pwned=7>"]-->F',
        "```",
        "",
      ].join("\n"),
    );
    await page.getByRole("button", { name: "Commit" }).click();
    await see(page).toHaveURL(/\/ada\/demo\/blob\/main\/README\.md$/);
    await visit(page, `${origin}/ada/demo`);
    await see(page.locator("figure.mermaid img")).toHaveCount(3, { timeout: 20_000 });
    expect(await page.locator(".markdown svg").count()).toBe(0);
    expect(await page.evaluate(() => (globalThis as { pwned?: unknown }).pwned)).toBeUndefined();
    expect(
      await page
        .locator(".markdown script, .markdown img[src='x']")
        .evaluateAll((found) =>
          found.map((e) => (e as unknown as { outerHTML: string }).outerHTML),
        ),
    ).toEqual([]);
    expect(await page.locator(".markdown a[href^='javascript']").count()).toBe(0);
    await page.getByRole("link", { name: "Guide" }).click();
    await see(page).toHaveURL(`${origin}/ada/demo/blob/main/docs/guide.md`);
    await see(page.getByRole("heading", { name: "Guide", exact: true })).toBeVisible();
  });

  it("downloads an archive, and shows the repository's settings", async () => {
    await visit(page, `${origin}/ada/demo`);
    await page.locator(".code-menu summary").click();
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 60_000 }),
      page.getByRole("link", { name: "Download .zip" }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^ada-demo-[0-9a-f]{7}\.zip$/);
    await page.goto(`${origin}/ada/demo/settings`);
    await see(page.getByLabel("Description")).toHaveValue("A demonstration");
    await accessible("repository settings");
  });

  it("opens a file whose name ends in .data, and keeps the pages' data out of caches", async () => {
    const put = await fetch(`${origin}/api/repos/ada/demo/contents/notes.data`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "Idempotency-Key": crypto.randomUUID(),
      },
      body: JSON.stringify({
        message: "Add notes.data",
        content: Buffer.from("plain notes\n").toString("base64"),
      }),
    });
    expect(put.status).toBe(200);
    await page.goto(`${origin}/ada/demo/blob/main/notes.data`);
    await see(page).toHaveURL(`${origin}/ada/demo/blob/main/notes.data/`);
    await see(settledFileView(page).getByText("plain notes")).toBeVisible({
      timeout: FILE_VIEW_SETTLED_MS,
    });
    const data = await page.request.get(`${origin}/ada/demo.data`);
    expect(data.status()).toBe(200);
    expect(data.headers()["cache-control"]).toBe("private, no-store");
  }, 180_000);

  it("keeps the colour scheme picked in the header, over the operating system's", async () => {
    // Retrying: a page's elements are there before its stylesheet has loaded.
    const backgroundIs = (colour: string) =>
      see(page.locator("body")).toHaveCSS("background-color", colour);
    const theme = () => page.locator("html").getAttribute("data-theme");
    const pressed = (name: string) =>
      see(schemeButton(name)).toHaveAttribute("aria-pressed", "true");
    const LIGHT = rgbOf(FJORD.light.page.bg);
    const DARK = rgbOf(FJORD.dark.page.bg);
    const path = "/ada/demo/commits";
    await visit(page, `${origin}${path}?from=header`);
    await pressed("System");
    expect(await theme()).toBeNull();

    await pickScheme("Dark");
    expect(page.url()).toBe(`${origin}${path}?from=header`);
    await pressed("Dark");
    expect(await theme()).toBe("dark");
    await backgroundIs(DARK);
    await accessible("forced dark");
    await backgroundIs(DARK);

    // Already there in the first bytes: no flash, and no script needed to apply it.
    const html = await (await page.request.get(`${origin}${path}`)).text();
    expect(html).toContain('<html lang="en" data-theme="dark"');
    await page.reload();
    await backgroundIs(DARK);

    await pickScheme("Light");
    await pressed("Light");
    await page.emulateMedia({ colorScheme: "dark" });
    await backgroundIs(LIGHT);
    await page.emulateMedia({ colorScheme: "light" });
    await accessible("forced light");

    await pickScheme("System");
    await pressed("System");
    expect(await theme()).toBeNull();
    expect((await page.context().cookies()).some((c) => c.name === "fyrden_theme")).toBe(false);
    await backgroundIs(LIGHT);
    await page.emulateMedia({ colorScheme: "dark" });
    await backgroundIs(DARK);
    await page.emulateMedia({ colorScheme: "light" });
  });

  it("keeps what is being written when the colour scheme changes", async () => {
    await visit(page, `${origin}/ada/demo/edit/main/?new=1`);
    const content = page.getByLabel("Content");
    await content.fill("Half a thought");
    // Set on this document: a reload or a navigation would lose it.
    await page.evaluate(() => {
      (globalThis as { sameDocument?: boolean }).sameDocument = true;
    });
    const url = page.url();
    await pickScheme("Dark");
    await see(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await see(page.locator("body")).toHaveCSS("background-color", rgbOf(FJORD.dark.page.bg));
    await see(content).toHaveValue("Half a thought");
    expect(page.url()).toBe(url);
    expect(await page.evaluate(() => (globalThis as { sameDocument?: boolean }).sameDocument)).toBe(
      true,
    );
    await reload(page);
    await see(page.locator("html")).toHaveAttribute("data-theme", "dark");

    await page.route("**/appearance", (route) => route.abort());
    await openAccountMenu();
    await schemeButton("Light").click();
    await see(schemeButton("Dark")).toHaveAttribute("aria-pressed", "true");
    await see(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.unroute("**/appearance");
    await pickScheme("System");
    await see(page.locator("html")).not.toHaveAttribute("data-theme", "dark");
  });

  it("checks a page in all six colour scheme states through the header's control, and puts it back", async () => {
    await visit(page, `${origin}/ada/demo/commits`);
    await pickScheme("Light");
    await page.emulateMedia({ colorScheme: "dark" });
    try {
      // A fault only Dark picked shows: the brand in a colour barely apart from its background
      // (exactly equal axe takes for hidden text). Through the stylesheet's own rules, which
      // the pages' Content Security Policy allows.
      await page.locator("html").evaluate(
        (html, [background, colour]) => {
          type Sheet = { href: string | null; cssRules: { length: number } };
          const root = html as unknown as {
            ownerDocument: {
              styleSheets: Iterable<Sheet & { insertRule(rule: string, at: number): void }>;
            };
          };
          const sheet = [...root.ownerDocument.styleSheets].find((s) =>
            s.href?.includes("/assets/"),
          );
          if (!sheet) throw new Error("no stylesheet");
          sheet.insertRule(
            `html[data-theme="dark"] header.site .brand { background-color: ${background} !important; color: ${colour} !important }`,
            sheet.cssRules.length,
          );
        },
        [FJORD.dark.page.bg, FJORD.dark.page.panel] as const,
      );
      const posted: string[] = [];
      const noted = (request: { url(): string; postData(): string | null }) => {
        if (new URL(request.url()).pathname === "/appearance")
          posted.push(new URLSearchParams(request.postData() ?? "").get("mode") ?? "");
      };
      page.on("request", noted);
      // On a failure the start is put back without waiting for the server (the failure is
      // what to report), so this waits for that post itself: the second Light one, after the
      // loop's own, once the failure is seen to be the one under Dark. Handled at once, so a
      // failure found sooner is what the test reports.
      let lights = 0;
      const restored = page.waitForEvent("requestfinished", {
        predicate: (request) =>
          new URL(request.url()).pathname === "/appearance" &&
          new URLSearchParams(request.postData() ?? "").get("mode") === "light" &&
          ++lights === 2,
      });
      restored.catch(() => undefined);
      const failure = await accessibleInEveryTheme(page, "a page with a fault").then(
        () => "no violation found",
        (error: Error) => error.message,
      );
      expect(failure).toContain("dark picked, the system in light");
      expect(failure).toContain("color-contrast");
      await restored;
      page.off("request", noted);
      expect(posted).toEqual(["system", "light", "dark", "light"]);
      await see(schemeButton("Light")).toHaveAttribute("aria-pressed", "true");
      expect(await page.evaluate('matchMedia("(prefers-color-scheme: dark)").matches')).toBe(true);
      const kept = (await page.context().cookies()).find((c) => c.name === "fyrden_theme");
      expect(kept?.value).toBe("light");

      await page.reload();
      await accessibleInEveryTheme(page, "commits");
    } finally {
      await page.emulateMedia({ colorScheme: "light" });
      await pickScheme("System");
    }
  });

  it("waits for the server to keep its own pick, not one still on its way", async () => {
    await visit(page, `${origin}/ada/demo/commits`);
    let release = () => {};
    const held = new Promise<void>((done) => {
      release = done;
    });
    let first = true;
    await page.route("**/appearance", async (route) => {
      if (first) {
        first = false;
        await held;
      }
      await route.continue();
    });
    try {
      // A pick of Light whose post is held on its way; the page shows it at once.
      await openAccountMenu();
      await schemeButton("Light").click();
      await see(page.locator("html")).toHaveAttribute("data-theme", "light");
      const checked = accessibleInEveryTheme(page, "commits, with a pick still on its way");
      // The check's own first pick (System) is shown, its post queued behind Light's: let
      // Light's land now, which must not count as System's.
      await see(schemeButton("System")).toHaveAttribute("aria-pressed", "true");
      release();
      await checked;
    } finally {
      release();
      await page.unroute("**/appearance");
      await page.emulateMedia({ colorScheme: "light" });
      await pickScheme("System");
    }
  });

  it("doesn't take a pick the server refused for one it kept", async () => {
    await visit(page, `${origin}/ada/demo/commits`);
    await see(schemeButton("System")).toHaveAttribute("aria-pressed", "true");
    await page.route("**/appearance", (route) =>
      new URLSearchParams(route.request().postData() ?? "").get("mode") === "system"
        ? route.fulfill({ status: 503, body: "" })
        : route.continue(),
    );
    try {
      const failure = await accessibleInEveryTheme(page, "commits").then(
        () => "no failure",
        (error: Error) => error.message,
      );
      expect(failure).toContain("system");
      expect(failure).toContain("503");
    } finally {
      await page.unroute("**/appearance");
      await page.emulateMedia({ colorScheme: "light" });
      await pickScheme("Light");
      await pickScheme("System");
    }
  });

  it("keeps the header's control on screen on a phone", async () => {
    const before = page.viewportSize();
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await visit(page, `${origin}/ada/demo`);
      await openAccountMenu();
      for (const name of ["System", "Light", "Dark"]) {
        await see(schemeButton(name)).toBeInViewport({ ratio: 1 });
      }
      const widest = await page.locator("html").evaluate((html) => html.scrollWidth);
      expect(widest, `${width}px wide`).toBeLessThanOrEqual(width);
    }
    if (before) await page.setViewportSize(before);
  });

  it("reaches every site and repository destination from 320 to 480 px, nothing clipped, the current one marked", async () => {
    const before = page.viewportSize();
    const site = page.getByRole("navigation", { name: "Site" });
    const account = page.getByRole("navigation", { name: "Account", exact: true });
    const tabs = page.getByRole("navigation", { name: "Repository" });
    const whole = async (nav: typeof site, count: number, where: string) => {
      await see(nav.getByRole("link")).toHaveCount(count);
      for (const link of await nav.getByRole("link").all())
        await see(link, `${await link.textContent()} ${where}`).toBeInViewport({ ratio: 1 });
      expect(
        await nav.evaluate((n) => n.scrollWidth <= n.clientWidth),
        `${where}: nothing hidden past its edge`,
      ).toBe(true);
    };
    const scrolled = async (nav: typeof site, count: number, where: string) => {
      await see(nav.getByRole("link")).toHaveCount(count);
      await see(nav.locator('[aria-current="page"]'), `the current one ${where}`).toBeInViewport({
        ratio: 1,
      });
      for (const link of await nav.getByRole("link").all()) {
        await link.evaluate((tab) => tab.scrollIntoView({ block: "nearest", inline: "nearest" }));
        await see(link, `${await link.textContent()} ${where}`).toBeInViewport({ ratio: 1 });
      }
    };
    for (const width of [320, 390, 480]) {
      await page.setViewportSize({ width, height: 800 });
      await visit(page, `${origin}/ada/demo/pulls`);
      await whole(site, 3, `site at ${width}px`);
      await scrolled(tabs, 9, `repository tabs at ${width}px`);
      await see(tabs.getByRole("link", { name: "Pull requests" })).toHaveAttribute(
        "aria-current",
        "page",
      );
      const [mark, chevron] = await Promise.all(
        [".identity-mark", ".account-menu-chevron"].map((part) =>
          accountMenu().locator("summary").locator(part).boundingBox(),
        ),
      );
      if (!mark) throw new Error("The account menu shows no one.");
      expect(mark.x + mark.width, `the account's mark at ${width}px`).toBeLessThanOrEqual(width);
      if (chevron)
        expect(
          chevron.x,
          `the account menu's chevron clear of its mark at ${width}px`,
        ).toBeGreaterThanOrEqual(mark.x + mark.width);
      await see(
        page.getByRole("searchbox", { name: "Search issues, pull requests and repositories" }),
      ).toBeInViewport({ ratio: 1 });
      await openAccountMenu();
      await whole(account, 3, `account menu at ${width}px`);
      for (const name of ["System", "Light", "Dark"])
        await see(schemeButton(name)).toBeInViewport({ ratio: 1 });
      expect(
        await page.locator("html").evaluate((html) => html.scrollWidth),
        `${width}px, the account menu open`,
      ).toBeLessThanOrEqual(width);
      await account.getByRole("link", { name: "Organizations" }).click();
      await see(page).toHaveURL(`${origin}/settings/organizations`);
      await see(accountMenu()).not.toHaveAttribute("open");
      await openAccountMenu();
      await see(account.getByRole("link", { name: "Organizations" })).toHaveAttribute(
        "aria-current",
        "page",
      );
      await see(site.getByRole("link", { name: "Repositories" })).not.toHaveAttribute(
        "aria-current",
      );
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await visit(page, `${origin}/ada/demo/settings`);
    await page.setViewportSize({ width: 320, height: 800 });
    await see(
      tabs.getByRole("link", { name: "Settings", exact: true }),
      "the current tab once the page narrows",
    ).toBeInViewport({ ratio: 1 });
    const code = tabs.getByRole("link", { name: "Code", exact: true });
    await code.focus();
    await see(code).toBeInViewport({ ratio: 1 });
    await page.setViewportSize({ width: 340, height: 800 });
    await see(code, "the focused tab once the page changes width").toBeInViewport({ ratio: 1 });
    if (before) await page.setViewportSize(before);
  });

  it("lists the repositories as rows and keeps the new repository form working, at 320 and 1280 px", async () => {
    const before = page.viewportSize();
    for (const width of [320, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await visit(page, `${origin}/`);
      const content = page.getByRole("main");
      const row = content
        .getByRole("list", { name: "Repositories" })
        .getByRole("listitem")
        .filter({ has: page.getByRole("link", { name: "ada/demo", exact: true }) });
      await see(row).toBeVisible();
      await see(row.getByText("Private", { exact: true })).toBeVisible();
      await see(row.getByText("A demonstration", { exact: true })).toBeVisible();
      await see(row.getByText(/^created \d{4}-\d{2}-\d{2}/)).toBeVisible();
      const open = content.getByRole("link", { name: "New repository" });
      await see(open).toBeInViewport({ ratio: 1 });
      await see(content.getByRole("heading", { name: "New repository" })).toBeHidden();
      await open.click();
      const dialog = page.getByRole("dialog", { name: "New repository" });
      await see(dialog).toBeInViewport({ ratio: 1 });
      await see(page).toHaveURL(`${origin}/`);
      expect(
        await page.locator("html").evaluate((html) => html.scrollWidth),
        `${width}px, the dialog open`,
      ).toBeLessThanOrEqual(width);
      await page.keyboard.press("Escape");
      await see(dialog).toBeHidden();
      expect(
        await page.locator("html").evaluate((html) => html.scrollWidth),
        `${width}px`,
      ).toBeLessThanOrEqual(width);
    }
    await page.getByRole("main").getByRole("link", { name: "New repository" }).click();
    const dialog = page.getByRole("dialog", { name: "New repository" });
    await dialog.getByLabel("Name").fill("demo");
    await dialog.getByRole("button", { name: "Create" }).click();
    await see(dialog.getByRole("alert")).toBeVisible();
    await see(dialog.getByLabel("Name")).toHaveValue("demo");
    await accessible("home with a refused name");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await see(dialog).toBeHidden();
    if (before) await page.setViewportSize(before);
  });

  it("says what went wrong on a page that is not there, and where to go next, at 320 and 1280 px", async () => {
    const before = page.viewportSize();
    for (const width of [320, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      const answer = await page.goto(`${origin}/ada/no-such-repository`);
      expect(answer?.status()).toBe(404);
      const content = page.getByRole("main");
      await see(content.getByRole("heading", { level: 1, name: "Not found" })).toBeVisible();
      const next = content.getByRole("navigation", { name: "Where to go next" });
      await see(next.getByRole("link", { name: "Your repositories" })).toBeVisible();
      await see(next.getByRole("link", { name: "Search" })).toBeVisible();
      expect(
        await page.locator("html").evaluate((html) => html.scrollWidth),
        `${width}px`,
      ).toBeLessThanOrEqual(width);
    }
    await accessible("not found");
    await page.goto(`${origin}/?cursor=not-a-cursor`);
    await see(page.getByRole("heading", { level: 1 })).toHaveText(/^Error \d{3}$/);
    await see(
      page.getByRole("main").getByText("The cursor is not one this API returned."),
    ).toBeVisible();
    await accessible("an error page");
    if (before) await page.setViewportSize(before);
  });

  it("offers only links a visitor can use on a page that is not there, and no router's words", async () => {
    const unknown = `${origin}/no/such/page/here/at-all`;
    const context = await page.context().browser()?.newContext();
    if (!context) throw new Error("no browser");
    try {
      const anyone = await context.newPage();
      await anyone.emulateMedia({ colorScheme: "light" });
      const answer = await anyone.goto(unknown);
      expect(answer?.status()).toBe(404);
      const header = anyone.getByRole("banner");
      for (const link of ["Fyrden", "Sign in"])
        await see(header.getByRole("link", { name: link })).toHaveCSS(
          "color",
          rgbOf(FJORD.light.chrome.mastFg),
        );
      const pressed = header.locator('button[aria-pressed="true"]');
      await see(pressed).toHaveCSS("background-color", rgbOf(FJORD.light.chrome.face));
      await see(pressed).toHaveCSS("color", rgbOf(FJORD.light.chrome.faceFg));
      const content = anyone.getByRole("main");
      await see(content.getByRole("heading", { level: 1, name: "Not found" })).toBeVisible();
      await see(
        content.getByRole("navigation", { name: "Where to go next" }).getByRole("link"),
      ).toHaveText(["Home", "Sign in"]);
      await see(content).not.toContainText("No route matches");
    } finally {
      await context.close();
    }
    const answer = await page.goto(unknown);
    expect(answer?.status()).toBe(404);
    await page.locator("html[data-hydrated]").waitFor({ state: "attached" });
    await see(page.getByRole("heading", { level: 1, name: "Not found" })).toBeVisible();
    await see(page.getByRole("main")).not.toContainText("No route matches");
    await page.goto(`${origin}/search`);
    await page.locator("html[data-hydrated]").waitFor({ state: "attached" });
    const refused = page.waitForResponse((response) => response.request().method() === "POST");
    await page.evaluate(() => {
      type Form = { method: string; action: string; submit(): void };
      const { document } = globalThis as unknown as {
        document: {
          documentElement: { dataset: Record<string, string> };
          body: { append(node: Form): void };
          createElement(tag: "form"): Form;
        };
      };
      document.documentElement.dataset.before = "";
      const form = document.createElement("form");
      form.method = "post";
      form.action = "/search";
      document.body.append(form);
      form.submit();
    });
    expect((await refused).status()).toBe(405);
    await page.locator("html[data-hydrated]:not([data-before])").waitFor({ state: "attached" });
    await see(page.getByRole("heading", { level: 1, name: "Error 405" })).toBeVisible();
    await see(page.getByRole("main")).not.toContainText("You made a POST request");
    await see(page.getByRole("main").locator(".message")).toHaveCount(0);
  });

  it("keeps Sign out on a phone and the header's controls apart, with the longest handle", async () => {
    await visit(page, `${origin}/settings/agents`);
    await page.getByPlaceholder("handle").fill("layout-bot");
    await page.getByRole("button", { name: "Create agent" }).click();
    await see(agentRow("layout-bot")).toBeVisible();
    await page.getByLabel("Agent handle").fill("layout-bot");
    await page.getByLabel("contents:read").check();
    await page.getByLabel("Repositories, as owner/name, one on each line").fill("ada/demo");
    await page.getByRole("button", { name: "Create grant" }).click();
    await see(statusOf(page.getByRole("main"))).toHaveText("Grant created for 1 repository.");

    const before = page.viewportSize();
    const longest = "a".repeat(39);
    const handle = page.locator("header.site .account-menu .identity-handle");
    const widen = () =>
      handle.evaluate((span, handle) => {
        span.textContent = handle;
      }, longest);
    const fontsReady = () =>
      page.evaluate(
        () =>
          (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document
            .fonts.ready,
      );
    const pageWidth = () => page.locator("html").evaluate((html) => html.scrollWidth);
    const headerRows = () =>
      page.locator("header.site .site-inner").evaluate((inner) => {
        const boxes = [...(inner as unknown as { children: Iterable<unknown> }).children]
          .map((child) =>
            (
              child as { getBoundingClientRect(): { top: number; bottom: number } }
            ).getBoundingClientRect(),
          )
          .sort((a, b) => a.top - b.top);
        let rows = 0;
        let bottom = Number.NEGATIVE_INFINITY;
        for (const box of boxes) {
          if (box.top >= bottom - 1) rows++;
          bottom = Math.max(bottom, box.bottom);
        }
        return rows;
      });
    const visitAtTop = async (url: string) => {
      await visit(page, url);
      await page.evaluate(() =>
        (globalThis as unknown as { scrollTo(x: number, y: number): void }).scrollTo(0, 0),
      );
    };
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 800 });
      await visitAtTop(`${origin}/settings/agents`);
      await fontsReady();
      await see(handle).toHaveAttribute("title", "ada");
      await widen();
      expect(await headerRows(), `header rows at ${width}px`).toBeLessThanOrEqual(2);
      expect(await pageWidth(), `${width}px with the longest handle`).toBeLessThanOrEqual(width);
      await openAccountMenu();
      const signOut = page.getByRole("button", { name: "Sign out" });
      await see(signOut).toBeInViewport({ ratio: 1 });
      const signOutBox = await signOut.boundingBox();
      expect(signOutBox?.height ?? 0, `Sign out's height at ${width}px`).toBeGreaterThanOrEqual(44);
      expect(signOutBox?.height ?? 0, `Sign out's height at ${width}px`).toBeLessThanOrEqual(48);
      expect(await pageWidth(), `${width}px, the account menu open`).toBeLessThanOrEqual(width);
      const grants = page.getByRole("list", { name: "Delegation grants" });
      await grants.getByText("1 repository", { exact: true }).click();
      const reach = grants.getByRole("list", { name: "Its repositories" });
      await see(reach.getByRole("listitem")).toHaveCount(1);
      await see(reach.getByRole("listitem")).toBeVisible();
      await see(reach.getByRole("link", { name: "ada/demo" })).toHaveAttribute("href", "/ada/demo");
      await see(reach).toHaveCSS("overflow-wrap", "anywhere");
      expect(await pageWidth(), `agents at ${width}px`).toBeLessThanOrEqual(width);
      const revoke = grants.getByRole("button", { name: "Revoke" });
      await revoke.scrollIntoViewIfNeeded();
      await see(revoke).toBeInViewport({ ratio: 1 });
      expect(await pageWidth(), `agents scrolled to Revoke at ${width}px`).toBeLessThanOrEqual(
        width,
      );
    }
    for (const width of [1024, 1152, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await visitAtTop(`${origin}/ada/demo`);
      await widen();
      await fontsReady();
      const links = await page.getByRole("navigation", { name: "Site" }).getByRole("link").all();
      const controls = [
        page.locator("header.site .brand"),
        ...links,
        page.locator("header.site .site-search"),
        page.locator("header.site .account-menu > summary"),
      ];
      const boxes = await Promise.all(controls.map((control) => control.boundingBox()));
      const search = boxes[links.length + 1];
      expect(search?.width ?? 0, `search at ${width}px`).toBeGreaterThanOrEqual(12 * 16);
      for (const [i, a] of boxes.entries()) {
        for (const b of boxes.slice(i + 1)) {
          const apart =
            !a ||
            !b ||
            a.x + a.width <= b.x ||
            a.x >= b.x + b.width ||
            a.y + a.height <= b.y ||
            a.y >= b.y + b.height;
          expect(apart, `header controls apart at ${width}px`).toBe(true);
        }
      }
      expect(await headerRows(), `header rows at ${width}px`).toBe(1);
      expect(await pageWidth(), `${width}px wide`).toBeLessThanOrEqual(width);
      await openAccountMenu();
      await see(page.getByRole("button", { name: "Sign out" })).toBeInViewport({ ratio: 1 });
      expect(await pageWidth(), `${width}px, the account menu open`).toBeLessThanOrEqual(width);
    }
    if (before) await page.setViewportSize(before);
  });

  it("keeps Organizations, the colour scheme and Sign out in the account menu, which closes on Escape, a press outside and a link followed", async () => {
    await visit(page, `${origin}/ada/demo`);
    const menu = accountMenu();
    const summary = menu.locator("summary");
    const signOut = page.getByRole("button", { name: "Sign out" });
    await see(summary).toHaveAccessibleName("Account: ada");
    await see(menu).not.toHaveAttribute("open");
    await see(signOut).toBeHidden();

    await summary.click();
    await see(menu).toHaveAttribute("open", "");
    await see(signOut).toBeVisible();
    await page.keyboard.press("Escape");
    await see(menu).not.toHaveAttribute("open");
    await see(summary).toBeFocused();

    await summary.click();
    await see(menu).toHaveAttribute("open", "");
    await page.locator("footer.site").click();
    await see(menu).not.toHaveAttribute("open");

    await pickScheme("Dark");
    await see(menu, "a pick leaves the menu open").toHaveAttribute("open", "");
    await pickScheme("System");
    await accessibleInEveryTheme(page, "a repository, the account menu open");
    await see(menu).toHaveAttribute("open", "");

    const account = page.getByRole("navigation", { name: "Account", exact: true });
    await see(account.getByRole("link")).toHaveText(["Tokens", "Organizations", "Notifications"]);
    await account.getByRole("link", { name: "Organizations" }).click();
    await see(page).toHaveURL(`${origin}/settings/organizations`);
    await see(menu).not.toHaveAttribute("open");

    const { page: tab, close } = await (stack as WebStack).signedIn(token);
    try {
      await visit(tab, `${origin}/settings/tokens`);
      await openAccountMenu(tab);
      await tab.getByRole("button", { name: "Sign out" }).click();
      await see(tab).toHaveURL(`${origin}/`);
      await tab.locator("html[data-hydrated]").waitFor({ state: "attached" });
      const banner = tab.getByRole("banner");
      await see(banner.getByRole("link", { name: "Sign in" })).toBeVisible();
      await see(accountMenu(tab)).toHaveCount(0);
      const scheme = banner.getByRole("form", { name: "Colour scheme" });
      for (const name of ["System", "Light", "Dark"]) {
        const button = scheme.getByRole("button", { name, exact: true });
        await see(button).toBeVisible();
        const box = await button.boundingBox();
        expect(box?.height ?? 0, `${name} signed out`).toBeGreaterThanOrEqual(24);
      }

      const headerTargets = [
        banner.getByRole("link", { name: "Fyrden" }),
        ...["System", "Light", "Dark"].map((name) =>
          scheme.getByRole("button", { name, exact: true }),
        ),
        banner.getByRole("link", { name: "Sign in" }),
      ];
      const headerBoxes = async () => {
        const boxes = [];
        for (const target of headerTargets) {
          const box = await target.boundingBox();
          if (!box) throw new Error("a signed-out header target has no box");
          boxes.push(box);
        }
        return boxes;
      };
      for (const width of [420, 390, 380]) {
        await tab.setViewportSize({ width, height: 800 });
        const centres = (await headerBoxes()).map((box) => box.y + box.height / 2);
        expect(
          Math.max(...centres) - Math.min(...centres),
          `the signed-out header on one row at ${width} px (vertical centres ${centres.join(", ")})`,
        ).toBeLessThanOrEqual(1);
      }
      await tab.setViewportSize({ width: 320, height: 800 });
      expect(
        await tab.evaluate<boolean>("document.documentElement.scrollWidth <= window.innerWidth"),
        "the signed-out header at 320 px stays within the window",
      ).toBe(true);
      const narrow = await headerBoxes();
      for (const [i, box] of narrow.entries()) {
        const target = headerTargets[i];
        if (!target) throw new Error(`no header target ${i}`);
        const minHeight = await target.evaluate((element) => {
          const view = element.ownerDocument.defaultView;
          if (!view) throw new Error("no window");
          return Number.parseFloat(view.getComputedStyle(element).minHeight);
        });
        expect(box.width, `header target ${i} wide enough at 320 px`).toBeGreaterThanOrEqual(24);
        expect(minHeight, `header target ${i} keeps a minimum height`).toBeGreaterThanOrEqual(24);
        expect(
          box.height,
          `header target ${i} as tall as its minimum at 320 px`,
        ).toBeGreaterThanOrEqual(minHeight - 0.5);
        for (const other of narrow.slice(i + 1)) {
          const across =
            Math.min(box.x + box.width, other.x + other.width) - Math.max(box.x, other.x);
          const down =
            Math.min(box.y + box.height, other.y + other.height) - Math.max(box.y, other.y);
          expect(across > 1 && down > 1, `header target ${i} overlaps another at 320 px`).toBe(
            false,
          );
        }
      }
    } finally {
      await close();
    }
  });

  it("closes the account menu when focus leaves it, so the panel never covers the focused control", async () => {
    const before = page.viewportSize();
    await page.setViewportSize({ width: 320, height: 800 });
    try {
      await visit(page, `${origin}/ada/demo`);
      const menu = accountMenu();
      const focusedUncovered = () =>
        page.evaluate<boolean>(
          `(() => {
            const at = document.activeElement;
            const box = at.getBoundingClientRect();
            const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
            return !!hit && at.contains(hit);
          })()`,
        );

      await openAccountMenu();
      await menu.locator("summary").focus();
      await page.keyboard.press("Shift+Tab");
      await see(page.getByRole("button", { name: "Go to a page" })).toBeFocused();
      await see(menu).not.toHaveAttribute("open");
      expect(await focusedUncovered(), "Go to a page").toBe(true);
      await page.keyboard.press("Shift+Tab");
      await see(page.locator("header.site .site-search input")).toBeFocused();
      expect(await focusedUncovered(), "search").toBe(true);
      await page.keyboard.press("Shift+Tab");
      await see(
        page.getByRole("navigation", { name: "Site" }).getByRole("link", { name: "Agents" }),
      ).toBeFocused();
      expect(await focusedUncovered(), "Agents").toBe(true);

      await openAccountMenu();
      await schemeButton("Dark").focus();
      await see(menu, "focus on a scheme button keeps it open").toHaveAttribute("open", "");
      const signOut = page.getByRole("button", { name: "Sign out" });
      await signOut.focus();
      await see(menu, "focus on Sign out keeps it open").toHaveAttribute("open", "");
      await page.keyboard.press("Tab");
      await see(menu).not.toHaveAttribute("open");
      expect(
        await page.evaluate<boolean>(
          `!document.querySelector("header.site details.account-menu").contains(document.activeElement)`,
        ),
      ).toBe(true);
      expect(await focusedUncovered(), "past Sign out").toBe(true);
    } finally {
      if (before) await page.setViewportSize(before);
    }
  });

  it("keeps the site nav's current page apart from its other links in forced colours", async () => {
    await page.emulateMedia({ forcedColors: "active" });
    try {
      await visit(page, `${origin}/settings/agents`);
      const site = page.getByRole("navigation", { name: "Site" });
      const current = site.getByRole("link", { name: "Agents" });
      const other = site.getByRole("link", { name: "Inbox" });
      await see(current).toHaveAttribute("aria-current", "page");
      await see(other).not.toHaveAttribute("aria-current");
      await see(current).toHaveCSS("border-bottom-style", "solid");
      await see(current).toHaveCSS("border-bottom-width", "2px");
      await see(other).toHaveCSS("border-bottom-style", "none");
      const heights = await Promise.all(
        [current, other].map(async (link) => (await link.boundingBox())?.height),
      );
      expect(heights[0]).toBe(heights[1]);
      await other.hover();
      await see(other).toHaveCSS("border-bottom-style", "solid");
      expect((await other.boundingBox())?.height).toBe(heights[1]);
      await page.mouse.move(0, 0);
    } finally {
      await page.emulateMedia({ forcedColors: "none" });
    }
  });

  it("draws code in Geist Mono, on the server's lines and in the renderer's, with the page's own font", async () => {
    const families = (on: Page, selector: string) =>
      on
        .locator(selector)
        .first()
        .evaluate((element) => {
          const { getComputedStyle, document } = globalThis as unknown as {
            getComputedStyle(element: unknown): { fontFamily: string };
            document: { fonts: Iterable<{ family: string; status: string }> };
          };
          const loaded = [...document.fonts].some(
            (face) =>
              face.family.replace(/^"|"$/g, "") === "Geist Mono Variable" &&
              face.status === "loaded",
          );
          return { fontFamily: getComputedStyle(element).fontFamily, loaded };
        });
    await stack?.withoutScript(async (plain) => {
      await plain.goto(`${origin}/ada/demo/blob/main/notes.data/`);
      await see(plain.locator(".file-lines code").first()).toBeVisible();
      const server = await families(plain, ".file-lines code");
      expect(server.fontFamily).toMatch(/^"Geist Mono Variable"/);
    });
    await visit(page, `${origin}/ada/demo/blob/main/notes.data/`);
    await see(page.locator(".file-view")).toHaveAttribute("data-drawn", "file", {
      timeout: FILE_VIEW_SETTLED_MS,
    });
    await page.evaluate(
      () =>
        (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document
          .fonts.ready,
    );
    const drawn = await families(page, ".file-view diffs-container [data-line]");
    expect(drawn.fontFamily).toMatch(/^"Geist Mono Variable"/);
    expect(drawn.loaded, "Geist Mono is loaded, not a fallback").toBe(true);
  });

  it("wraps a long refused repository name on a phone", async () => {
    const before = page.viewportSize();
    await page.setViewportSize({ width: 320, height: 800 });
    await visit(page, `${origin}/settings/agents`);
    const longName = "m".repeat(80);
    await page.getByLabel("Agent handle").fill("layout-bot");
    await page.getByLabel("contents:read").check();
    await page.getByLabel("Repositories, as owner/name, one on each line").fill(longName);
    await page.getByRole("button", { name: "Create grant" }).click();
    await see(page.getByRole("alert")).toHaveText(
      `${longName} is not a repository name: write owner/name.`,
    );
    await page.evaluate(
      () =>
        (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document
          .fonts.ready,
    );
    const width = await page.locator("html").evaluate((html) => html.scrollWidth);
    expect(width, "agents with a refused long name at 320px").toBeLessThanOrEqual(320);
    if (before) await page.setViewportSize(before);
  });

  it("draws a README's diagram again when the operating system's scheme changes", async () => {
    await page.goto(`${origin}/ada/demo`);
    const diagram = page.getByRole("img", { name: "Diagram" }).first();
    await see(diagram).toBeVisible();
    const light = await diagram.getAttribute("src");
    const drawnIn = (colour: string) => new RegExp(encodeURIComponent(colour));
    expect(light).toMatch(drawnIn(FJORD.light.page.panel));
    await page.emulateMedia({ colorScheme: "dark" });
    await see(diagram).toHaveAttribute("src", drawnIn(FJORD.dark.page.panel));
    await page.emulateMedia({ colorScheme: "light" });
    await see(diagram).toHaveAttribute("src", drawnIn(FJORD.light.page.panel));
  });

  it("takes a colour scheme without JavaScript, signed out", async () => {
    const browser = page.context().browser();
    if (!browser) throw new Error("The stack's page has no browser.");
    const context = await browser.newContext({ javaScriptEnabled: false });
    try {
      const visitor = await context.newPage();
      await visitor.goto(`${origin}/`);
      await visitor.getByRole("button", { name: "Dark", exact: true }).click();
      await see(visitor.locator("html")).toHaveAttribute("data-theme", "dark");
      const pressed = visitor.getByRole("button", { name: "Dark", exact: true });
      await see(pressed).toHaveAttribute("aria-pressed", "true");
      await pressed.hover();
      await see(pressed).toHaveCSS("background-color", rgbOf(FJORD.dark.chrome.face));
      await see(pressed).toHaveCSS("color", rgbOf(FJORD.dark.chrome.faceFg));
      await visitor.emulateMedia({ forcedColors: "active" });
      await visitor.mouse.move(0, 0);
      const fill = () =>
        pressed.evaluate((button) => {
          const { getComputedStyle } = globalThis as unknown as {
            getComputedStyle(element: unknown): { backgroundColor: string; color: string };
          };
          const { backgroundColor, color } = getComputedStyle(button);
          return [backgroundColor, color];
        });
      const resting = await fill();
      expect(resting).not.toContain(rgbOf(FJORD.dark.chrome.face));
      await pressed.hover();
      expect(await fill(), "the pressed button under the pointer in forced colours").toEqual(
        resting,
      );
      await see(visitor).toHaveURL(`${origin}/`);
    } finally {
      await context.close();
    }
  });

  it("takes no form post from another origin, and changes nothing", async () => {
    const cookie = (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
    const readme = () =>
      fetch(`${origin}/api/repos/ada/demo/readme`, {
        headers: { Authorization: `Bearer ${token}` },
      }).then((r) => r.json() as Promise<{ sha: string }>);
    const before = await readme();
    for (const [path, fields] of [
      ["/?index", { name: "evil" }],
      ["/settings/tokens", { type: "git", days: "30" }],
      ["/settings/agents", { intent: "create-agent", handle: "evil-bot" }],
      ["/settings/notifications", { intent: "settings", watching: "on" }],
      ["/ada/demo/settings", { intent: "delete", confirm: "demo" }],
      ["/ada/demo/edit/main/README.md", { intent: "save", content: "pwned" }],
    ] as const) {
      const res = await fetch(`${origin}${path}`, {
        method: "POST",
        redirect: "manual",
        headers: { Origin: "https://evil.example", Cookie: cookie },
        body: new URLSearchParams(fields),
      });
      // Refused by React Router's own origin check (400) or the page's (403).
      expect([400, 403], path).toContain(res.status);
    }
    const api = (path: string) =>
      fetch(`${origin}/api${path}`, { headers: { Authorization: `Bearer ${token}` } });
    expect((await api("/repos/ada/demo")).status).toBe(200);
    expect((await api("/repos/ada/evil")).status).toBe(404);
    expect((await api("/agents/evil-bot")).status).toBe(404);
    expect((await readme()).sha).toBe(before.sha);
  });

  it("sends a Content Security Policy whose nonce only the page's own scripts carry", async () => {
    const response = await page.goto(`${origin}/ada/demo`);
    const policy = response?.headers()["content-security-policy"] ?? "";
    const nonce = /script-src 'self' 'nonce-([^']+)'/.exec(policy)?.[1];
    expect(nonce, policy).toBeTruthy();
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("frame-ancestors 'none'");
    // Every inline script React Router rendered carries it (the browser hides the
    // attribute's value from the DOM, but keeps it in the `nonce` property).
    const inline = await page.evaluate(() => {
      // In the page (this package has no DOM types).
      const { document } = globalThis as unknown as {
        document: { querySelectorAll(selector: string): ArrayLike<{ nonce: string }> };
      };
      return Array.from(document.querySelectorAll("script:not([src])"), (s) => s.nonce);
    });
    expect(inline.length).toBeGreaterThan(0);
    expect(inline.every((n) => n === nonce)).toBe(true);
    const head = await fetch(`${origin}/`, { method: "HEAD" });
    expect(head.headers.get("content-security-policy")).toMatch(/script-src 'self' 'nonce-/);
    const again = await page.goto(`${origin}/ada/demo`);
    expect(again?.headers()["content-security-policy"]).not.toContain(nonce);
  });

  it("creates a git token and an agent", async () => {
    await visit(page, `${origin}/settings/tokens`);
    await page.getByRole("button", { name: "Create token" }).click();
    await see
      .poll(async () =>
        (await shownSecrets(statusOf(page.getByRole("main")), GIT_TOKEN)).map((s) => s.shaped),
      )
      .toEqual([true]);
    await accessible("tokens");
    await visit(page, `${origin}/settings/agents`);
    await page.getByPlaceholder("handle").fill("ada-bot");
    await page.getByRole("button", { name: "Create agent" }).click();
    await see(agentRow("ada-bot")).toBeVisible();
    await accessible("agents");
  });

  it("keeps the tokens page within a phone's width, with tokens listed and a new one shown", async () => {
    const before = page.viewportSize();
    const pageWidth = () => page.locator("html").evaluate((html) => html.scrollWidth);
    try {
      for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 800 });
        await visit(page, `${origin}/settings/tokens`);
        await see(
          page.getByRole("main").getByRole("button", { name: "Revoke" }).first(),
        ).toBeVisible();
        expect(await pageWidth(), `tokens at ${width}px`).toBeLessThanOrEqual(width);
        await page.getByRole("button", { name: "Create token" }).click();
        const made = statusOf(page.getByRole("main"));
        await see
          .poll(async () =>
            (await shownSecrets(made, GIT_TOKEN)).map(
              (s) => s.shaped && s.visible && inViewport(s),
            ),
          )
          .toEqual([true]);
        expect(await pageWidth(), `tokens with a new one at ${width}px`).toBeLessThanOrEqual(width);
      }
    } finally {
      if (before) await page.setViewportSize(before);
    }
  });

  it("brings each new token into view under its heading and warning, also one made right after another", async () => {
    const before = page.viewportSize();
    const made = statusOf(page.getByRole("main"));
    const shown = () => shownSecrets(made, GIT_TOKEN);
    const heading = made.getByRole("heading", { name: /^Your new .* token$/ });
    const warning = made.getByText("Copy it now: it is not shown again.");
    try {
      for (const [width, height, roomy] of [
        [1280, 700, true],
        [390, 500, true],
        [390, 240, false],
      ] as const) {
        await page.setViewportSize({ width, height });
        await visit(page, `${origin}/settings/tokens`);
        const create = page.getByRole("button", { name: "Create token" });
        const shownWith = async (what: string) => {
          await see
            .poll(async () => (await shown()).map((s) => inViewport(s, 1)), {
              message: `${what} at ${width}×${height}`,
            })
            .toEqual([true]);
          if (roomy) {
            await see(heading, `${what}'s heading at ${width}×${height}`).toBeInViewport();
            await see(warning, `${what}'s warning at ${width}×${height}`).toBeInViewport();
          }
        };
        await create.click();
        await shownWith("a new token");
        const one = (await shown()).map((s) => s.digest);
        await create.scrollIntoViewIfNeeded();
        await see.poll(async () => (await shown()).map((s) => inViewport(s))).toEqual([false]);
        await create.click();
        await shownWith("the next token");
        const two = (await shown()).map((s) => s.digest);
        expect(two.length === 1 && two[0] !== one[0], "a second, different token").toBe(true);
      }
    } finally {
      if (before) await page.setViewportSize(before);
    }
  });

  it("holds an account settings page's navigation and main within the repository settings' width", async () => {
    const before = page.viewportSize();
    const span = async (nav: string, content: string) => {
      const start = await page.locator(nav).boundingBox();
      const end = await page.locator(content).boundingBox();
      return { left: start?.x, right: end && end.x + end.width };
    };
    try {
      for (const width of [1280, 1600]) {
        await page.setViewportSize({ width, height: 900 });
        await visit(page, `${origin}/ada/demo/settings`);
        const repository = await span(
          'nav[aria-label="Repository settings"]',
          "main .settings-content",
        );
        for (const path of ["/settings/agents", "/settings/tokens"]) {
          await visit(page, `${origin}${path}`);
          await see(page.getByRole("main")).toHaveCSS("max-width", "1216px");
          const account = await span('nav[aria-label="Account settings"]', "main");
          expect(account, `${path} at ${width}px`).toEqual(repository);
        }
      }
    } finally {
      if (before) await page.setViewportSize(before);
    }
  });

  it("leads between the account settings pages at 320 and 1280 px, each in the page's width", async () => {
    const before = page.viewportSize();
    const pages = [
      ["/settings/agents", "Agents", "Create agent", "Handle"],
      ["/settings/tokens", "Tokens", "Create token", null],
      ["/settings/notifications", "Notifications", "Add address", "Add an address"],
      ["/settings/organizations", "Organizations", null, null],
    ] as const;
    try {
      for (const width of [320, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        for (const [path, name, control, field] of pages) {
          await visit(page, `${origin}${path}`);
          const nav = page.getByRole("navigation", { name: "Account settings" });
          for (const [, other] of pages)
            await see(nav.getByRole("link", { name: other, exact: true })).toBeInViewport();
          await see(nav.getByRole("link", { name, exact: true })).toHaveAttribute(
            "aria-current",
            "page",
          );
          if (control)
            await see(page.getByRole("main").getByRole("button", { name: control })).toBeVisible();
          if (field && width === 1280) {
            const box = await page
              .getByRole("main")
              .getByLabel(field, { exact: true })
              .boundingBox();
            expect(box?.width, `${field} on ${path} at ${width}px`).toBeLessThanOrEqual(26 * 16);
          }
          const widest = await page.locator("html").evaluate((html) => html.scrollWidth);
          expect(widest, `${path} at ${width}px`).toBeLessThanOrEqual(width);
        }
        await page
          .getByRole("navigation", { name: "Account settings" })
          .getByRole("link", { name: "Tokens", exact: true })
          .click();
        await see(page).toHaveURL(`${origin}/settings/tokens`);
      }
    } finally {
      if (before) await page.setViewportSize(before);
    }
  });

  it("marks the current settings page by its edge, not colour alone, in forced colours at 320 and 1280 px", async () => {
    const before = page.viewportSize();
    const edgeOf = (link: Locator) =>
      link.evaluate((element) => {
        const { getComputedStyle } = globalThis as unknown as {
          getComputedStyle(element: unknown): { borderLeftWidth: string };
        };
        return Number.parseFloat(getComputedStyle(element).borderLeftWidth);
      });
    try {
      await page.emulateMedia({ forcedColors: "active" });
      for (const [path, nav, current] of [
        ["/settings/tokens", "Account settings", "Tokens"],
        ["/ada/demo/settings", "Repository settings", "General"],
      ] as const) {
        for (const width of [320, 1280]) {
          await page.setViewportSize({ width, height: 900 });
          await visit(page, `${origin}${path}`);
          const links = page.getByRole("navigation", { name: nav }).getByRole("link");
          const marked = links.and(page.locator('[aria-current="page"]'));
          await see(marked).toHaveAccessibleName(current);
          const others = await Promise.all(
            (await links.and(page.locator(':not([aria-current="page"])')).all()).map(edgeOf),
          );
          const edge = await edgeOf(marked);
          expect(others.length, `${nav} at ${width}px`).toBeGreaterThan(0);
          expect(edge, `${nav}'s current link's edge at ${width}px`).toBeGreaterThanOrEqual(
            Math.max(...others) + 2,
          );
        }
      }
    } finally {
      await page.emulateMedia({ forcedColors: "none" });
      if (before) await page.setViewportSize(before);
    }
  });

  it("shows an agent as one, in words, with its state as a word", async () => {
    await visit(page, `${origin}/settings/agents`);
    const row = agentRow("ada-bot");
    await see(row.locator(".identity-handle")).toHaveText("ada-bot");
    await see(row.locator(".identity-tag")).toHaveText("agent");
    await see(row.locator(".identity-tag")).toBeVisible();
    expect(await row.locator(".identity").ariaSnapshot()).toBe("- text: ada-bot agent");
    await see(row.locator(".identity")).toHaveAttribute("data-kind", "agent");
    await see(row.locator(".identity-mark")).toHaveAttribute("aria-hidden", "true");
    await see(row.locator(".status-badge")).toHaveText("Active");
    const you = page.locator("header.site .account-menu > summary .identity");
    await see(you).toHaveAttribute("data-kind", "human");
    await see(you.locator(".identity-mark")).toHaveAttribute("aria-hidden", "true");
    await see(you.locator(".identity-handle")).toHaveText("ada");
  });

  it("lists a repository's files as rows that name their kind, at 320 and 1280 px", async () => {
    const before = page.viewportSize();
    const files = page.getByRole("list", { name: "Files" });
    const row = (name: string) => files.getByRole("listitem").filter({ hasText: name });
    for (const width of [320, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      await visit(page, `${origin}/ada/demo`);
      await see(row("docs/").getByRole("img", { name: "Folder" })).toBeVisible();
      await see(row("README.md").getByRole("img", { name: "File" })).toBeVisible();
      await see(row("notes.data").getByRole("img", { name: "File" })).toBeVisible();
      await see(files.getByRole("img")).toHaveCount(3);
      await see(page.getByRole("link", { name: "Add a file" })).toBeInViewport();
      await see(page.getByRole("link", { name: "Go to file" })).toBeVisible();
      await page.locator(".code-menu summary").click();
      await see(page.getByRole("link", { name: "Download .tar.gz" })).toBeVisible();
      const widest = await page.locator("html").evaluate((html) => html.scrollWidth);
      expect(widest, `repository home at ${width}px`).toBeLessThanOrEqual(width);
    }
    await files.getByRole("link", { name: "docs/", exact: true }).click();
    await see(page).toHaveURL(`${origin}/ada/demo/tree/main/docs`);
    await see(row("guide.md").getByRole("img", { name: "File" })).toBeVisible();
    await row("guide.md").getByRole("link", { name: "guide.md", exact: true }).click();
    await see(page).toHaveURL(`${origin}/ada/demo/blob/main/docs/guide.md`);
    if (before) await page.setViewportSize(before);
  });

  it("heads the folder, file, blame, editor and history pages with the repository and the path, at 320 and 1280 px", async () => {
    const folder = `${"unbroken".repeat(12)}`;
    const name = `${"longname".repeat(12)}.md`;
    const path = `deep/${folder}/${name}`;
    await visit(page, `${origin}/ada/demo/edit/main/?new=1`);
    await page.getByLabel("File name").fill(path);
    await page.getByLabel("Content").fill("# Long\n");
    await page.getByRole("button", { name: "Commit" }).click();
    await see(page).toHaveURL(`${origin}/ada/demo/blob/main/${path}`);
    const crumbs = page.getByRole("navigation", { name: "Path" });
    const before = page.viewportSize();
    for (const width of [320, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      for (const [at, controls] of [
        [`tree/main/deep/${folder}`, ["Go to file", "Add a file here"]],
        [`blob/main/${path}`, ["Go to file", "Raw", "Edit", "History", "Blame"]],
        [`blame/main/${path}`, ["File", "History"]],
        [`edit/main/${path}`, []],
        [`edit/main/deep/${folder}?new=1`, []],
        [`commits/main/${path}`, ["View file"]],
        ["commits", [/^Add README\.md, files at [0-9a-f]{7}$/]],
      ] as const) {
        await visit(page, `${origin}/ada/demo/${at}`);
        const main = page.getByRole("main");
        await see(main.getByRole("navigation", { name: "Repository" })).toBeVisible();
        if (at.startsWith("edit/")) {
          await see(main.getByLabel("Content")).toBeVisible();
          await see(main.getByRole("button", { name: "Commit", exact: true })).toBeVisible();
        }
        if (!at.startsWith("commits")) {
          await see(crumbs.getByRole("link", { name: "demo", exact: true })).toBeVisible();
          await see(crumbs.getByRole("link", { name: "main", exact: true })).toBeVisible();
        }
        for (const control of controls)
          await see(main.getByRole("link", { name: control, exact: true }).first()).toBeVisible();
        const widest = await page.locator("html").evaluate((html) => html.scrollWidth);
        expect(widest, `${at} at ${width}px`).toBeLessThanOrEqual(width);
      }
    }
    await visit(page, `${origin}/ada/demo/blob/main/${path}`);
    await crumbs.getByRole("link", { name: "deep", exact: true }).click();
    await see(page).toHaveURL(`${origin}/ada/demo/tree/main/deep`);
    await see(crumbs.locator('[aria-current="page"]')).toHaveText("deep");
    await accessible("a folder under its path");
    if (before) await page.setViewportSize(before);
  });

  it("styles the repository home and the agents page from their own stylesheets without JavaScript", async () => {
    await stack?.withoutScript(async (plain) => {
      await plain.goto(`${origin}/ada/demo`);
      await see(plain.getByRole("list", { name: "Files" })).toHaveCSS("list-style-type", "none");
      await see(plain.locator(".repo-home")).toHaveCSS("display", "grid");
      await see(plain.locator(".repo-visibility")).toHaveText("Private");
      await plain.goto(`${origin}/settings/agents`);
      const state = plain.locator(".status-badge").first();
      await see(state).toHaveCSS("min-height", "24px");
      await see(state).toHaveCSS("background-color", rgbOf(FJORD.light.chrome.okWash));
    });
  });

  it("sets what notification email is sent, and says the deployment sends none yet", async () => {
    await visit(page, `${origin}/settings/notifications`);
    await see(page.getByText("No address yet")).toBeVisible();
    await page.getByLabel("Threads you take part in").check();
    await page.getByRole("button", { name: "Save" }).click();
    await see(page.getByRole("status")).toContainText("saved");
    await visit(page, `${origin}/settings/notifications`);
    await see(page.getByLabel("Threads you take part in")).toBeChecked();
    await see(page.getByLabel("Repositories you watch")).not.toBeChecked();
    await page.getByLabel("Add an address").fill("ada@example.com");
    await page.getByRole("button", { name: "Add address" }).click();
    await see(page.getByRole("alert")).toContainText("sends no email");
    await accessible("notifications");
  });

  it("never had a script, style or image refused by the policy on any page", () => {
    expect(stack?.refused).toEqual([]);
  });
  it("serves unsubscribe links on the public origin, with no credential", async () => {
    // A link as an email carries it (signed with the deployment's key), for an address it never
    // had: answered as any, nothing written.
    const id = `eml_${randomBytes(16)
      .toString("hex")
      .toUpperCase()
      .replace(/[ILOU]/g, "0")
      .slice(0, 26)}`;
    const payload = `v1.${id}.watching`;
    const mac = createHmac("sha256", Buffer.from((stack as WebStack).emailKey, "base64url"))
      .update(payload)
      .digest("base64url");
    const link = `${origin}/unsubscribe?t=${encodeURIComponent(`${payload}.${mac}`)}`;
    const opened = await fetch(link);
    expect(opened.status).toBe(200);
    expect(await opened.text()).toContain('method="post"');
    const head = await fetch(link, { method: "HEAD" });
    expect(head.status).toBe(200);
    const oneClick = await fetch(link, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
      redirect: "manual",
    });
    expect(oneClick.status).toBe(200);
    const forged = await fetch(`${origin}/unsubscribe?t=v1.forged`, { method: "POST" });
    // On a wrong answer, what the Workers logged says why.
    expect(forged.status, `${await forged.text()}\n${stack?.output().slice(-6000)}`).toBe(400);
  });
});

describe("the home header's New repository link", () => {
  it("leaves a modified click to the browser, as a link", async () => {
    await visit(page, `${origin}/`);
    const opened = page.context().waitForEvent("page");
    await page
      .getByRole("link", { name: "New repository" })
      .click({ modifiers: ["ControlOrMeta"] });
    const tab = await opened;
    await tab.waitForLoadState();
    expect(new URL(tab.url()).search).toBe("?new=1");
    await tab.close();
    await see(page.getByRole("dialog", { name: "New repository" })).toBeHidden();
    await see(page).toHaveURL(`${origin}/`);
  });

  it("closes the New repository dialog on Escape and hands focus back", async () => {
    await visit(page, `${origin}/`);
    const open = page.getByRole("main").getByRole("link", { name: "New repository" });
    await open.click();
    const dialog = page.getByRole("dialog", { name: "New repository" });
    await see(dialog).toBeVisible();
    await see(dialog.getByRole("textbox", { name: "Name" })).toBeFocused();
    await page.keyboard.press("Escape");
    await see(dialog).toBeHidden();
    await see(open).toBeFocused();
    await see(page).toHaveURL(`${origin}/`);
  });
});

describe("the web UI without scripts", () => {
  it("opens New repository as a form on the page, keeping a refused name", async () => {
    await stack?.withoutScript(async (plain) => {
      await plain.goto(`${origin}/`);
      await plain.getByRole("link", { name: "New repository" }).click();
      await see(plain).toHaveURL(`${origin}/?new=1`);
      const form = plain.getByRole("region", { name: "New repository" });
      await form.getByLabel("Name").fill("demo");
      await form.getByRole("button", { name: "Create" }).click();
      const refused = plain.getByRole("region", { name: "New repository" });
      await see(refused.getByRole("alert")).toBeVisible();
      await see(refused.getByLabel("Name")).toHaveValue("demo");
      await refused.getByLabel("Name").fill("plain-made");
      await refused.getByRole("button", { name: "Create" }).click();
      await see(plain).toHaveURL(`${origin}/ada/plain-made`);
    });
  });

  it("takes an expiry preset whatever the custom length holds", async () => {
    await stack?.rest("POST", "/agents", { handle: "plain-bot" });
    await stack?.withoutScript(async (plain) => {
      await plain.goto(`${origin}/settings/agents`);
      await plain.getByLabel("Agent handle").fill("plain-bot");
      await plain.getByLabel("contents:read").check();
      await plain.getByLabel("Repositories, as owner/name, one on each line").fill("ada/demo");
      await plain.getByLabel("Custom length, in days").fill("1e");
      await plain.getByLabel("7 days").check();
      await plain.getByRole("button", { name: "Create grant" }).click();
      await see(statusOf(plain.getByRole("main"))).toHaveText("Grant created for 1 repository.");
    });
    const listed = await stack?.rest<{
      grants: { agent: string; created_at: number; expires_at: number }[];
    }>("GET", "/grants");
    const made = listed?.grants.find((g) => g.agent === "plain-bot");
    expect((made?.expires_at ?? 0) - (made?.created_at ?? 0)).toBe(7 * 86_400_000);
  });
});

describe("connecting an agent", () => {
  it("shows this instance's MCP URL and each client's setup, from the agents page", async () => {
    await visit(page, `${origin}/settings/agents`);
    await page.getByRole("link", { name: "Connect an agent" }).click();
    await see(page).toHaveURL(`${origin}/settings/agents/connect`);
    await see(page.getByRole("heading", { level: 1, name: "Connect an agent" })).toBeVisible();
    await see(page.locator(".connect-snippet").first()).toHaveText(`${origin}/mcp`);
    await see(page.getByText("contents:write includes merging pull requests")).toBeVisible();
    for (const client of ["Claude Code", "Codex", "Other MCP clients"])
      await see(page.getByRole("button", { name: `Copy ${client} setup` })).toBeVisible();
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.getByRole("button", { name: "Copy MCP server URL" }).click();
    await see(
      page.locator(".copy-control").filter({ hasText: "MCP server URL" }).getByRole("status"),
    ).toHaveText("MCP server URL copied.");
    expect(
      await page.evaluate(() =>
        (
          globalThis as unknown as { navigator: { clipboard: { readText(): Promise<string> } } }
        ).navigator.clipboard.readText(),
      ),
    ).toBe(`${origin}/mcp`);
    await accessible("connect an agent");
    await page.evaluate(() => {
      Object.defineProperty(
        (globalThis as unknown as { navigator: object }).navigator,
        "clipboard",
        { value: undefined, configurable: true },
      );
    });
    const codex = page.getByRole("button", { name: "Copy Codex setup" });
    await codex.click();
    await see(page.getByRole("button", { name: "Not copied Codex setup" })).toBeVisible();
    await see(page.getByText("Select the text and copy it.")).toBeVisible();
    await see(
      page.locator(".copy-control").filter({ hasText: "Codex setup" }).getByRole("status"),
    ).toHaveText("Codex setup was not copied: select it and copy it.");
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 800 });
      expect(
        await page.locator("html").evaluate((html) => html.scrollWidth),
        `connect at ${width}px`,
      ).toBeLessThanOrEqual(width);
    }
    await page.setViewportSize({ width: 1280, height: 720 });
  });

  it("grants a picked repository with a preset lifetime, and draws the chain", async () => {
    await visit(page, `${origin}/settings/agents/connect?repository=ada%2Fdemo`);
    await page.getByRole("link", { name: "grant it only that repository" }).click();
    await see(page).toHaveURL(`${origin}/settings/agents?repository=ada%2Fdemo#new-grant`);
    await page.locator("html[data-hydrated]").waitFor({ state: "attached" });
    await page.getByPlaceholder("handle").fill("picker-bot");
    await page.getByRole("button", { name: "Create agent" }).click();
    await see(page.getByRole("main").getByText("Agent created.")).toBeVisible();
    const picker = page.getByRole("list", { name: "Your repositories" });
    await see(picker.getByLabel("ada/demo")).toBeChecked();
    await page.getByLabel("Filter your repositories").fill("plain");
    await see(picker.getByLabel("ada/demo")).toBeHidden();
    await see(picker.getByLabel("ada/plain-made")).toBeVisible();
    await page.getByLabel("Filter your repositories").press("Enter");
    await see(page.getByRole("main").getByRole("alert")).toHaveCount(0);
    await page.getByLabel("Agent handle").fill("picker-bot");
    await page.getByLabel("pull_requests:read").check();
    await see(page.getByText("Includes merging pull requests, as well as pushing.")).toBeVisible();
    await page.getByLabel("7 days").check();
    await see(page.getByLabel("Custom length, in days")).toHaveValue("7");
    await accessible("the grant builder");
    await page.getByRole("button", { name: "Create grant" }).click();
    await see(statusOf(page.getByRole("main"))).toHaveText("Grant created for 1 repository.");
    const row = page
      .getByRole("list", { name: "Delegation grants" })
      .getByRole("listitem")
      .filter({ hasText: "picker-bot" });
    await see(row.locator(".grant-chain")).toHaveText(/ada.*picker-bot/);
    const listed = await stack?.rest<{
      grants: { agent: string; created_at: number; expires_at: number }[];
    }>("GET", "/grants");
    const made = listed?.grants.find((g) => g.agent === "picker-bot");
    expect((made?.expires_at ?? 0) - (made?.created_at ?? 0)).toBe(7 * 86_400_000);
  });

  it("keeps a picked repository the page can no longer list, after a refusal", async () => {
    await stack?.rest("POST", "/user/repos", { name: "gone-soon" });
    await visit(page, `${origin}/settings/agents`);
    await page.getByLabel("Agent handle").fill("picker-bot");
    await page.getByLabel("contents:read").check();
    await page.getByRole("list", { name: "Your repositories" }).getByLabel("ada/gone-soon").check();
    const typed = page.getByLabel("Repositories, as owner/name, one on each line");
    await typed.fill("ada/demo");
    await page.getByLabel("Custom", { exact: true }).check();
    await page.getByLabel("Custom length, in days").fill("0");
    await stack?.rest("DELETE", "/repos/ada/gone-soon");
    await page.getByRole("button", { name: "Create grant" }).click();
    await see(page.getByRole("main").getByRole("alert")).toHaveText(
      "A grant lasts 1 to 365 whole days: pick a length or write one.",
    );
    await see(
      page.getByRole("list", { name: "Your repositories" }).getByLabel("ada/gone-soon"),
    ).toHaveCount(0);
    await see(typed).toHaveValue("ada/gone-soon\nada/demo");
  });

  it("passes axe under forced colours on the pages this changes", async () => {
    try {
      for (const path of ["/", "/settings/agents", "/settings/agents/connect", "/search"]) {
        await visit(page, `${origin}${path}`);
        await page.emulateMedia({ forcedColors: "active" });
        await accessible(`${path} in forced colours`);
        await page.emulateMedia({ forcedColors: null });
      }
      await visit(page, `${origin}/`);
      await page.emulateMedia({ forcedColors: "active" });
      const open = page.getByRole("link", { name: "New repository" });
      const resting = await open.evaluate((link) => {
        const style = (
          globalThis as unknown as {
            getComputedStyle(e: unknown): { backgroundColor: string; color: string };
          }
        ).getComputedStyle(link);
        return [style.backgroundColor, style.color];
      });
      await open.hover();
      await see(open).toHaveCSS("background-color", resting[0] ?? "");
      await see(open).toHaveCSS("color", resting[1] ?? "");
      await open.click();
      await accessible("the new repository dialog in forced colours");
    } finally {
      await page.emulateMedia({ forcedColors: null });
    }
  });
});
