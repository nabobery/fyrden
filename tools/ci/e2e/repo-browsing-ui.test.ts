// Needs `pnpm --filter @fyrden/web build` first (turbo does it).
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  accessible,
  accessibleInEveryTheme,
  see,
  startWebStack,
  visit,
  type WebStack,
  withRoute,
} from "./web-stack.js";

const OWNER = "ada";
const NAME = "browse";
const SLASHED = "feature/x";
const PERCENT = "a%2Fb";
const TAG = "v1.0";
const SHARED = "same";
const FLATTENED = "flat";
const LINES = Array.from({ length: 40 }, (_, i) => `const line${i + 1} = ${i + 1};`).join("\n");
const WIDE_CODE = `const wide = "${"w".repeat(400)}";`;
const BLOCKS = Array.from({ length: 2_500 }, (_, i) => `const line${i + 1} = ${i + 1};`).join("\n");
const DIAGRAM = `graph LR\n  A["${"d".repeat(300)}"] --> B`;
const MERMAID = /\/assets\/mermaid(\.core)?-[\w-]{8}\.js$/;

let stack: WebStack;
let page: Page;
const R = () => `${stack.origin}/${OWNER}/${NAME}`;

type Browser = {
  navigator: { clipboard: { readText(): Promise<string> } };
  getComputedStyle(element: unknown): { borderTopStyle: string };
};
const clipboard = (on: Page) =>
  on.evaluate(() => (globalThis as unknown as Browser).navigator.clipboard.readText());

async function axe(on: Page, rules: string[]): Promise<string[]> {
  const found = await new AxeBuilder({ page: on }).withRules(rules).analyze();
  return found.violations.flatMap((v) =>
    v.nodes.map((n) => `${v.id}: ${n.target.join(" ")}: ${n.failureSummary ?? ""}`),
  );
}

beforeAll(async () => {
  stack = await startWebStack(OWNER, { runSeam: true });
  ({ page } = stack);
  await stack.rest("POST", "/user/repos", { name: NAME });
  const { token } = await stack.rest<{ token: string }>("POST", "/user/git-tokens", {});
  const remote = `http://x-access-token:${token}@127.0.0.1:${stack.port}/${OWNER}/${NAME}.git`;
  const work = join(stack.scratch, NAME);
  await mkdir(join(work, "src"), { recursive: true });
  await mkdir(join(work, "docs"), { recursive: true });
  await stack.git(["init", "-q", "-b", "main", work], stack.scratch);
  await writeFile(
    join(work, "README.md"),
    `# Browse\n\nSome words.\n\n\`\`\`ts\n${WIDE_CODE}\n\`\`\`\n`,
  );
  await writeFile(join(work, "a.txt"), "a\n");
  await writeFile(join(work, "lines.ts"), `${LINES}\n`);
  await writeFile(join(work, "pinned.ts"), `${BLOCKS}\n`);
  await writeFile(join(work, "src", "main.ts"), "export {};\n");
  await writeFile(join(work, "big.ts"), `${BLOCKS}\n`);
  await writeFile(
    join(work, "docs", "guide.md"),
    `# Guide\n\n\`\`\`ts\n${WIDE_CODE}\n\`\`\`\n\n\`\`\`mermaid\n${DIAGRAM}\n\`\`\`\n`,
  );
  await stack.git(["add", "-A"], work);
  await stack.git(["commit", "-q", "-m", "first"], work);
  await stack.git(["branch", SLASHED], work);
  await stack.git(["branch", PERCENT], work);
  await stack.git(["tag", TAG], work);
  await stack.git(["tag", SHARED], work);
  await stack.git(["checkout", "-q", "--detach"], work);
  await stack.git(["rm", "-rq", "src"], work);
  await writeFile(join(work, "src"), "now a file\n");
  await stack.git(["add", "src"], work);
  await stack.git(["commit", "-q", "-m", "src is a file"], work);
  await stack.git(["tag", FLATTENED], work);
  await stack.git(["checkout", "-q", "main"], work);
  await stack.git(["checkout", "-q", "-b", SHARED], work);
  await writeFile(join(work, "a.txt"), "on the branch\n");
  await stack.git(["commit", "-q", "-am", "branch only"], work);
  await stack.git(["checkout", "-q", "main"], work);
  await stack.git(
    [
      "push",
      "-q",
      remote,
      "main",
      SLASHED,
      PERCENT,
      TAG,
      FLATTENED,
      `refs/heads/${SHARED}`,
      `refs/tags/${SHARED}`,
    ],
    work,
  );
  await stack.rest("PATCH", `/repos/${OWNER}/${NAME}`, {
    description: "A repository to browse",
    is_template: true,
  });
}, 180_000);

afterAll(async () => {
  await stack?.stop();
});

describe("the repository home", () => {
  it("lists folders before files", async () => {
    await visit(page, R());
    const names = await page
      .getByRole("list", { name: "Files" })
      .locator(".entry-name")
      .allTextContents();
    expect(names).toEqual([
      "docs/",
      "src/",
      "README.md",
      "a.txt",
      "big.ts",
      "lines.ts",
      "pinned.ts",
    ]);
  });

  it("switches branch and tag, a slash and a literal %2F each one segment of the URL", async () => {
    await visit(page, R());
    const switcher = page.locator(".ref-switcher");
    await switcher.locator("summary").click();
    await see(switcher.getByRole("link", { name: "main" })).toHaveAttribute("aria-current", "page");
    await switcher.getByRole("searchbox", { name: "Find a branch or tag" }).fill("feat");
    await see(switcher.getByRole("link", { name: PERCENT })).toHaveCount(0);
    await switcher.getByRole("link", { name: SLASHED }).click();
    await see(page).toHaveURL(`${R()}/tree/feature%2Fx`);
    await see(page.locator(".ref-switcher summary code")).toHaveText(SLASHED);

    await page.locator(".ref-switcher summary").click();
    await page.locator(".ref-switcher").getByRole("link", { name: PERCENT }).click();
    await see(page).toHaveURL(`${R()}/tree/a%252Fb`);
    await see(page.locator(".ref-switcher summary code")).toHaveText(PERCENT);

    await page.locator(".ref-switcher summary").click();
    await page.locator(".ref-switcher").getByRole("link", { name: TAG }).click();
    await see(page).toHaveURL(`${R()}/tree/refs%2Ftags%2F${TAG}`);
    await see(page.locator(".ref-switcher-kind")).toHaveText("Tag");
    await see(page.locator(".ref-switcher summary code")).toHaveText(TAG);
  });

  it("opens the file a folder became at the ref chosen, the switcher kept", async () => {
    await visit(page, `${R()}/tree/main/src`);
    await page.locator(".ref-switcher summary").click();
    await page.locator(".ref-switcher").getByRole("link", { name: FLATTENED }).click();
    await see(page).toHaveURL(`${R()}/blob/refs%2Ftags%2F${FLATTENED}/src`);
    await see(page.locator(".file-view")).toContainText("now a file");
    await see(page.locator(".ref-switcher summary")).toBeVisible();
  });

  it("opens a tag that shares a branch's name at the tag's own commit", async () => {
    await visit(page, `${R()}/blob/main/a.txt`);
    await page.locator(".ref-switcher summary").click();
    const tags = page.locator(".ref-switcher-group").filter({ hasText: "Tags" });
    await tags.getByRole("link", { name: SHARED }).click();
    await see(page).toHaveURL(`${R()}/blob/refs%2Ftags%2F${SHARED}/a.txt`);
    await see(page.locator(".ref-switcher-kind")).toHaveText("Tag");
    await see(page.locator(".file-view")).toContainText("a");
    await see(page.locator(".file-view")).not.toContainText("on the branch");
    await page.locator(".ref-switcher summary").click();
    const branches = page.locator(".ref-switcher-group").filter({ hasText: "Branches" });
    await branches.getByRole("link", { name: SHARED }).click();
    await see(page).toHaveURL(`${R()}/blob/${SHARED}/a.txt`);
    await see(page.locator(".file-view")).toContainText("on the branch");
  });

  it("keeps the switcher where the file is missing at the ref chosen", async () => {
    await visit(page, `${R()}/blob/${TAG}/new.txt`);
    await see(page.getByText("This file doesn't exist at")).toBeVisible();
    await see(page.locator(".ref-switcher summary")).toBeVisible();
    await see(page.getByRole("link", { name: `See the top of ${TAG}` })).toBeVisible();
  });

  it("opens Code, Fork and Use template inside the window at 390 and 320 px", async () => {
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await visit(page, R());
      for (const [summary, panel] of [
        [".code-menu > summary", ".code-menu-panel"],
        [".repo-action-menu > summary >> text=Fork", ".repo-action-menu[open] .repo-action-panel"],
        [
          ".repo-action-menu > summary >> text=Use template",
          ".repo-action-menu[open] .repo-action-panel",
        ],
        [".ref-switcher > summary", ".ref-switcher-panel"],
      ] as const) {
        await page.locator(summary).click();
        const box = await page.locator(panel).boundingBox();
        expect(box, `${panel} at ${width}px`).not.toBeNull();
        expect(box?.x ?? -1, `${panel} at ${width}px`).toBeGreaterThanOrEqual(0);
        expect((box?.x ?? 0) + (box?.width ?? 0), `${panel} at ${width}px`).toBeLessThanOrEqual(
          width,
        );
        await page.keyboard.press("Escape");
      }
    }
    await page.setViewportSize({ width: 1280, height: 900 });
  });

  it("keeps the file open when switching ref on a file page, and closes on Escape", async () => {
    await visit(page, `${R()}/blob/main/src/main.ts`);
    const summary = page.locator(".ref-switcher summary");
    await summary.click();
    await see(page.locator(".ref-switcher-panel")).toBeVisible();
    await page.keyboard.press("Escape");
    await see(page.locator(".ref-switcher-panel")).toBeHidden();
    await see(summary).toBeFocused();
    await summary.click();
    await page.locator(".ref-switcher").getByRole("link", { name: SLASHED }).click();
    await see(page).toHaveURL(`${R()}/blob/feature%2Fx/src/main.ts`);
  });

  it("switches ref with no script, by its plain links", async () => {
    await stack.withoutScript(async (plain) => {
      await plain.goto(R());
      await plain.locator(".ref-switcher summary").click();
      await plain.locator(".ref-switcher").getByRole("link", { name: SLASHED }).click();
      await see(plain).toHaveURL(`${R()}/tree/feature%2Fx`);
    });
  });

  it("copies the clone URL and the MCP endpoint from Code, saying so", async () => {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: stack.origin,
    });
    await visit(page, R());
    await page.locator(".code-menu summary").click();
    await see(page.getByLabel("Clone with HTTPS")).toHaveValue(`${R()}.git`);
    await see(page.getByLabel("MCP endpoint")).toHaveValue(`${stack.origin}/mcp`);
    await see(page.getByRole("link", { name: "Download .zip" })).toBeVisible();
    await see(page.getByRole("link", { name: "Download .tar.gz" })).toBeVisible();
    const said = page.locator(".code-menu .copy-button [role=status]");
    await see(said).toHaveCount(2);
    await see(said.first()).toHaveText("");
    await page.getByRole("button", { name: "Copy clone URL" }).click();
    await see(said.first()).toHaveText("Copied.");
    expect(await clipboard(page)).toBe(`${R()}.git`);
    await page.getByRole("button", { name: "Copy MCP endpoint" }).click();
    await see(said.nth(1)).toHaveText("Copied.");
    expect(await clipboard(page)).toBe(`${stack.origin}/mcp`);
    await accessible(page, "the repository home with Code open");
  });

  it("frames the README in a card, its wide code block a focusable named region at 390 and 320 px", async () => {
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await visit(page, R());
      await see(page.locator(".repo-readme .markdown-source")).toHaveCount(0);
      const block = page.getByRole("region", { name: "Code block 1" });
      await see(block).toHaveAttribute("tabindex", "0");
      await see(block.locator("code span").first()).toBeAttached();
      expect(await axe(page, ["scrollable-region-focusable"])).toEqual([]);
      const widest = await page.locator("html").evaluate((html) => html.scrollWidth);
      expect(widest, `repository home at ${width}px`).toBeLessThanOrEqual(width);
      const card = await page
        .locator(".repo-readme")
        .evaluate(
          (element) => (globalThis as unknown as Browser).getComputedStyle(element).borderTopStyle,
        );
      expect(card).toBe("solid");
    }
    await page.setViewportSize({ width: 1280, height: 900 });
  });

  it("stars and unstars, counting the star", async () => {
    await visit(page, R());
    await page.getByRole("button", { name: /^Star/ }).click();
    await see(page.getByRole("button", { name: /^Unstar/ })).toBeVisible();
    await see(page.locator(".repo-about-fact")).toHaveText("1 star");
    await page.getByRole("button", { name: /^Unstar/ }).click();
    await see(page.getByRole("button", { name: /^Star/ })).toBeVisible();
    await see(page.locator(".repo-about-fact")).toHaveText("0 stars");
  });

  it("forks under a name of the viewer's choosing, and says why a taken name is refused", async () => {
    await visit(page, R());
    await page.locator(".repo-action-menu summary", { hasText: "Fork" }).click();
    const name = page.getByLabel("Name of your fork");
    await see(name).toHaveValue(`${NAME}-fork`);
    await name.fill(NAME);
    await page.getByRole("button", { name: "Fork", exact: true }).click();
    await see(page.locator(".message")).toBeVisible();
    await see(page).toHaveURL(R());

    await name.fill(`${NAME}-fork`);
    await page.getByRole("button", { name: "Fork", exact: true }).click();
    await see(page).toHaveURL(`${stack.origin}/${OWNER}/${NAME}-fork`);
    await see(page.locator(".badge", { hasText: "Fork" })).toBeVisible();
  });

  it("creates a repository from the template", async () => {
    await visit(page, R());
    await page.locator(".repo-action-menu summary", { hasText: "Use template" }).click();
    await page.getByLabel("Name of the new repository").fill("from-template");
    await page.getByRole("button", { name: "Create repository" }).click();
    await see(page).toHaveURL(`${stack.origin}/${OWNER}/from-template`);
    await see(page.getByRole("list", { name: "Files" }).getByText("lines.ts")).toBeVisible();
  });
});

describe("a Markdown file's diagram", () => {
  it("keeps its source out of the tab order until it is drawn", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await withRoute(
      page,
      MERMAID,
      async (route) => {
        await held;
        await route.continue();
      },
      async () => {
        await visit(page, `${R()}/blob/main/docs/guide.md`);
        await see(page.getByRole("region", { name: "Code block 1" })).toHaveAttribute(
          "tabindex",
          "0",
        );
        const source = page.locator(".markdown pre:has(> code.language-mermaid)");
        await see(source).toBeVisible();
        await page.getByRole("region", { name: "Code block 1" }).focus();
        await page.keyboard.press("Tab");
        await see(source).not.toBeFocused();
        const focused = () =>
          page.evaluate(() => {
            const { activeElement: at } = (
              globalThis as unknown as {
                document: { activeElement: { tagName: string; className: string } };
              }
            ).document;
            return `${at.tagName}.${at.className}`;
          });
        const before = await focused();
        release();
        await see(page.locator("figure.mermaid img")).toBeVisible({ timeout: 30_000 });
        expect(await focused()).toBe(before);
      },
    );
  });

  it("makes its source reachable by keyboard when it can't be drawn", async () => {
    await withRoute(
      page,
      MERMAID,
      (route) => route.abort(),
      async () => {
        await visit(page, `${R()}/blob/main/docs/guide.md`);
        const source = page.locator(".markdown pre:has(> code.language-mermaid)");
        await see(source).toHaveAttribute("tabindex", "0");
        await see(source).toHaveAttribute("aria-label", "Code block 2");
      },
    );
  });
});

describe("a file page", () => {
  it("has Go to line and Copy file in its file bar, and copies the whole file", async () => {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: stack.origin,
    });
    await visit(page, `${R()}/blob/main/big.ts`);
    const bar = page.locator(".file-bar");
    await see(page.locator(".file-line")).toHaveCount(2_000);
    await see(bar.getByLabel("Go to line")).toBeVisible();
    await bar.getByRole("button", { name: "Copy file" }).click();
    await see(bar.locator("[role=status]")).toHaveText("Copied.");
    expect(await clipboard(page)).toBe(`${BLOCKS}\n`);
    await visit(page, `${R()}/blob/main/lines.ts`);
    const raw: string[] = [];
    await withRoute(
      page,
      /\/raw\//,
      async (route) => {
        raw.push(route.request().url());
        await route.fulfill({ status: 401 });
      },
      async () => {
        await bar.getByRole("button", { name: "Copy file" }).click();
        await see(bar.locator("[role=status]")).toHaveText("Copied.");
        expect(await clipboard(page)).toBe(`${LINES}\n`);
        expect(raw).toEqual([]);
      },
    );
    await bar.getByLabel("Go to line").fill("30");
    await bar.getByRole("button", { name: "Go" }).click();
    await see(page).toHaveURL(`${R()}/blob/main/lines.ts?line=30#L30`);
  });

  it("starts the copy status afresh at another ref", async () => {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: stack.origin,
    });
    await visit(page, `${R()}/blob/main/a.txt`);
    await page.locator(".file-bar").getByRole("button", { name: "Copy file" }).click();
    await see(page.locator(".file-bar [role=status]")).toHaveText("Copied.");
    await page.locator(".ref-switcher summary").click();
    const branches = page.locator(".ref-switcher-group").filter({ hasText: "Branches" });
    await branches.getByRole("link", { name: SHARED }).click();
    await see(page.locator(".file-view")).toContainText("on the branch");
    await see(page.locator(".file-bar [role=status]")).toHaveText("");
  });

  it("copies the file as shown, though its branch moved since", async () => {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: stack.origin,
    });
    await visit(page, `${R()}/blob/main/pinned.ts`);
    const { sha } = await stack.rest<{ sha: string }>(
      "GET",
      `/repos/${OWNER}/${NAME}/contents/pinned.ts?ref=main`,
    );
    await stack.rest("PUT", `/repos/${OWNER}/${NAME}/contents/pinned.ts`, {
      message: "Change pinned",
      content: Buffer.from("changed\n").toString("base64"),
      sha,
    });
    const read = page.waitForResponse((res) => new URL(res.url()).pathname.includes("/raw/"));
    await page.locator(".file-bar").getByRole("button", { name: "Copy file" }).click();
    const answer = await read;
    expect(new URL(answer.url()).pathname).toMatch(/\/raw\/[0-9a-f]{40}\/pinned\.ts/);
    expect(await answer.text()).toBe(`${BLOCKS}\n`);
    await see(page.locator(".file-bar [role=status]")).toHaveText("Copied.");
    expect(await clipboard(page)).toBe(`${BLOCKS}\n`);
  });

  it("uses the wide container on blob, blame and log pages", async () => {
    const [{ id: repoId }, { commit }, { id: actor }] = await Promise.all([
      stack.rest<{ id: string }>("GET", `/repos/${OWNER}/${NAME}`),
      stack.rest<{ commit: { sha: string } }>("GET", `/repos/${OWNER}/${NAME}/branches/main`),
      stack.rest<{ id: string }>("GET", "/user"),
    ]);
    const started = await fetch(`${stack.origin}/__runs/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        repoId,
        sha: commit.sha,
        ref: "refs/heads/main",
        event: "push",
        actor,
        workflow: {
          path: ".github/workflows/ci.yml",
          source:
            "on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo",
        },
        github: { ref: "refs/heads/main", event_name: "push" },
      }),
    });
    expect(started.status, await started.clone().text()).toBe(200);
    const { runId, answer } = (await started.json()) as { runId: string; answer: { ok: boolean } };
    expect(answer.ok).toBe(true);
    const { jobs } = await stack.rest<{ jobs: { id: number }[] }>(
      "GET",
      `/repos/${OWNER}/${NAME}/actions/runs/${runId}/jobs`,
    );
    expect(jobs[0]?.id).toBeDefined();
    const log = `actions/runs/${runId}/job/${jobs[0]?.id}/log`;
    for (const path of ["blob/main/lines.ts", "blame/main/lines.ts", log]) {
      await visit(page, `${R()}/${path}`);
      await see(page.locator("main.wide")).toHaveCount(1);
    }
  });

  it("has plain line links that pass target size at 390 and 320 px", async () => {
    const renderer = /\/assets\/(worker|shiki)-[^/]+\.js$/;
    await withRoute(
      page,
      renderer,
      (route) => route.abort(),
      async () => {
        for (const width of [390, 320]) {
          await page.setViewportSize({ width, height: 900 });
          await visit(page, `${R()}/blob/main/lines.ts`);
          await see(page.locator(".file-view")).toHaveAttribute("data-drawn", "text", {
            timeout: 30_000,
          });
          expect(await axe(page, ["target-size", "scrollable-region-focusable"])).toEqual([]);
          const rows = await page
            .locator(".file-line")
            .evaluateAll((lines) => lines.slice(0, 5).map((l) => l.getBoundingClientRect().height));
          expect(rows).toEqual([20, 20, 20, 20, 20]);
        }
      },
    );
    await stack.withoutScript(async (plain) => {
      await plain.goto(`${R()}/blame/main/lines.ts`);
      const number = plain.locator(".blame-num > a").first();
      await see(number).toBeVisible();
      const box = await number.boundingBox();
      expect(box?.height).toBeGreaterThanOrEqual(24);
      expect(box?.width).toBeGreaterThanOrEqual(24);
    });
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await withRoute(
        page,
        renderer,
        (route) => route.abort(),
        async () => {
          await visit(page, `${R()}/blame/main/lines.ts`);
          await see(page.locator(".blame-file")).toHaveAttribute("data-drawn", "text", {
            timeout: 30_000,
          });
          await see(page.locator(".blame-num > a").first()).toBeVisible();
          expect(await axe(page, ["target-size"])).toEqual([]);
        },
      );
    }
    await page.setViewportSize({ width: 1280, height: 900 });
  });
});

describe("the branches and tags pages", () => {
  const rowOf = (list: string, name: string) =>
    page
      .getByRole("list", { name: list, exact: true })
      .getByRole("listitem")
      .filter({ has: page.getByRole("link", { name, exact: true }) });

  it("list every branch from the switcher, the default and protected marked, with their links", async () => {
    await stack.rest("POST", `/repos/${OWNER}/${NAME}/rulesets`, {
      name: "keep feature/x",
      enforcement: "active",
      target: "branch",
      conditions: { ref_name: { include: [`refs/heads/${SLASHED}`], exclude: [] } },
      rules: [{ type: "deletion" }],
    });
    await visit(page, R());
    await page.locator(".ref-switcher summary").click();
    await page.locator(".ref-switcher").getByRole("link", { name: "View all branches" }).click();
    await see(page).toHaveURL(`${R()}/branches`);
    await see(page.getByRole("link", { name: "Branches", exact: true })).toHaveAttribute(
      "aria-current",
      "page",
    );
    const names = await page
      .getByRole("list", { name: "Branches", exact: true })
      .locator(".ref-listing-name a")
      .allTextContents();
    expect(names).toEqual([PERCENT, SLASHED, "main", SHARED]);
    await see(rowOf("Branches", "main").getByText("Default", { exact: true })).toBeVisible();
    await see(rowOf("Branches", "main").getByRole("link", { name: /^Compare/ })).toHaveCount(0);
    await see(rowOf("Branches", SLASHED).getByText("Protected", { exact: true })).toBeVisible();
    await see(rowOf("Branches", SHARED).getByText("Protected", { exact: true })).toHaveCount(0);
    await see(rowOf("Branches", SLASHED).getByRole("link", { name: /^Compare/ })).toHaveAttribute(
      "href",
      `/${OWNER}/${NAME}/compare/main...feature%2Fx`,
    );
    await rowOf("Branches", SLASHED)
      .getByRole("link", { name: /commit/ })
      .click();
    await see(page).toHaveURL(new RegExp(`/${OWNER}/${NAME}/commit/[0-9a-f]{40}$`));
    await page.goBack();
    await rowOf("Branches", PERCENT).getByRole("link", { name: PERCENT, exact: true }).click();
    await see(page).toHaveURL(`${R()}/tree/a%252Fb`);
    await visit(page, `${R()}/branches`);
    await accessibleInEveryTheme(page, "branches");
  });

  it("list every tag by its full ref, so a tag that shares a branch's name opens the tag", async () => {
    await visit(page, `${R()}/blob/main/a.txt`);
    await page.locator(".ref-switcher summary").click();
    await page.locator(".ref-switcher").getByRole("link", { name: "View all tags" }).click();
    await see(page).toHaveURL(`${R()}/tags`);
    const names = await page
      .getByRole("list", { name: "Tags", exact: true })
      .locator(".ref-listing-name a")
      .allTextContents();
    expect(names).toEqual([FLATTENED, SHARED, TAG]);
    await see(rowOf("Tags", TAG).getByRole("link", { name: /since this tag/ })).toHaveAttribute(
      "href",
      `/${OWNER}/${NAME}/compare/refs%2Ftags%2Fv1.0...main`,
    );
    await rowOf("Tags", SHARED).getByRole("link", { name: SHARED, exact: true }).click();
    await see(page).toHaveURL(`${R()}/tree/refs%2Ftags%2F${SHARED}`);
    await see(page.locator(".ref-switcher-kind")).toHaveText("Tag");
    await visit(page, `${R()}/tags`);
    await accessibleInEveryTheme(page, "tags");
  });

  it("fit 390 and 320 px, and are 404 for a repository that is not there", async () => {
    const before = page.viewportSize();
    try {
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 800 });
        for (const path of ["branches", "tags"]) {
          await visit(page, `${R()}/${path}`);
          expect(
            await page.locator("html").evaluate((html) => html.scrollWidth),
            `${path} at ${width}px`,
          ).toBe(width);
        }
      }
    } finally {
      if (before) await page.setViewportSize(before);
    }
    const missing = await page.goto(`${stack.origin}/${OWNER}/no-such-repo/branches`);
    expect(missing?.status()).toBe(404);
  });
});

describe("the w shortcut", () => {
  const switcher = () => page.locator(".ref-switcher");
  const filter = () => switcher().getByRole("searchbox", { name: "Find a branch or tag" });

  it("opens the ref switcher at its filter, except while typing, with a modifier or in a dialog", async () => {
    await visit(page, R());
    await see(switcher().locator("summary")).toHaveAttribute("aria-keyshortcuts", "w");
    await page.locator(".code-menu summary").click();
    await page.locator("#clone-url").focus();
    await page.keyboard.press("w");
    await see(switcher()).not.toHaveAttribute("open", "");
    await page.locator("#clone-url").blur();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Shift+W");
    await page.keyboard.press("Alt+w");
    await see(switcher()).not.toHaveAttribute("open", "");
    await page.getByRole("link", { name: "Go to file" }).click();
    await page
      .getByRole("dialog", { name: "Go to file" })
      .getByRole("button", { name: "Close" })
      .focus();
    await page.keyboard.press("w");
    await see(switcher()).not.toHaveAttribute("open", "");
    await page.keyboard.press("Escape");
    await page.keyboard.press("w");
    await see(switcher()).toHaveAttribute("open", "");
    await see(filter()).toBeFocused();
    await page.keyboard.type("feat");
    await see(switcher().getByRole("link", { name: PERCENT })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await see(switcher()).not.toHaveAttribute("open", "");
  });

  it("closes the Code menu first, so nothing covers the switcher at 320 px", async () => {
    const before = page.viewportSize();
    await page.setViewportSize({ width: 320, height: 800 });
    try {
      await visit(page, R());
      await page.locator(".code-menu summary").click();
      await page.locator(".code-menu summary").focus();
      await page.keyboard.press("w");
      await see(page.locator(".code-menu")).not.toHaveAttribute("open", "");
      await see(switcher()).toHaveAttribute("open", "");
      await switcher().getByRole("link", { name: "View all branches" }).click();
      await see(page).toHaveURL(`${R()}/branches`);
    } finally {
      if (before) await page.setViewportSize(before);
    }
  });

  it("is turned off with t, by the same choice", async () => {
    await visit(page, R());
    await page.getByRole("link", { name: "Go to file" }).click();
    const use = page.getByRole("checkbox", { name: /Use the t and w shortcuts/ });
    await use.uncheck();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await see(switcher().locator("summary")).not.toHaveAttribute("aria-keyshortcuts");
    await page.keyboard.press("w");
    await see(switcher()).not.toHaveAttribute("open", "");
    await page.getByRole("link", { name: "Go to file" }).click();
    await use.check();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await page.keyboard.press("w");
    await see(switcher()).toHaveAttribute("open", "");
  });
});
