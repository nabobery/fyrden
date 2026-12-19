// A long unbroken word in Markdown, on a phone, in a real browser against both
// Workers under one wrangler dev: the word breaks and the page does not scroll
// sideways. Needs `pnpm --filter @fyrden/web build` first (turbo does it).
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { see, startWebStack, visit, type WebStack } from "./web-stack.js";

const PHONE = 390;
const handle = "ada";
const name = "words";
const WORD = "w".repeat(100);

let stack: WebStack;
let page: Page;

const issue = (title: string, body: string) =>
  stack.rest<{ number: number }>("POST", `/repos/${handle}/${name}/issues`, { title, body });

const pageOf = (number: number) => `${stack.origin}/${handle}/${name}/issues/${number}`;

/** The page once its Markdown is drawn: until then it shows the source in a `pre`, which scrolls by itself. */
async function drawn(number: number): Promise<void> {
  await visit(page, pageOf(number));
  await see(page.locator(".markdown").first()).toBeVisible();
  await see(page.locator(".markdown-source")).toHaveCount(0);
}

const widest = () => page.locator("html").evaluate((html) => html.scrollWidth);

beforeAll(async () => {
  stack = await startWebStack(handle);
  page = stack.page;
  await stack.rest("POST", "/user/repos", { name });
  await page.setViewportSize({ width: PHONE, height: 800 });
}, 180_000);

afterAll(async () => {
  await stack?.stop();
});

describe("a long unbroken word in Markdown on a phone", () => {
  it("breaks in an issue's body, with no sideways scroll", async () => {
    const { number } = await issue("In the body", WORD);
    await drawn(number);
    await see(page.locator(".markdown p").getByText(WORD)).toBeVisible();
    expect(await widest()).toBeLessThanOrEqual(PHONE);
  });

  it("breaks in a comment, with no sideways scroll", async () => {
    const { number } = await issue("In a comment", "Short.");
    await stack.rest("POST", `/repos/${handle}/${name}/issues/${number}/comments`, { body: WORD });
    await drawn(number);
    await see(page.locator(".timeline .markdown p").getByText(WORD)).toBeVisible();
    expect(await widest()).toBeLessThanOrEqual(PHONE);
  });

  it("leaves a code block on one line, scrolling in its own panel", async () => {
    const { number } = await issue("In a code block", `\`\`\`\n${WORD}\n\`\`\``);
    await drawn(number);
    const panel = page.locator(".markdown pre");
    const { scrolls, lines } = await panel.evaluate((pre, length) => {
      const SHOW_TEXT = 4;
      const text = pre.ownerDocument.createTreeWalker(pre, SHOW_TEXT).nextNode();
      if (!text) throw new Error("no text in the code block");
      const range = pre.ownerDocument.createRange();
      range.setStart(text, 0);
      range.setEnd(text, length);
      return { scrolls: pre.scrollWidth > pre.clientWidth, lines: range.getClientRects().length };
    }, WORD.length);
    expect(scrolls).toBe(true);
    expect(lines).toBe(1);
    expect(await widest()).toBeLessThanOrEqual(PHONE);
  });

  it("leaves the words of a wide table whole", async () => {
    const cells = [
      "production",
      "deployment",
      "international",
      "authentication",
      "organization",
      "documentation",
    ];
    const row = (of: readonly string[]) => `| ${of.join(" | ")} |`;
    const { number } = await issue(
      "In a table",
      [row(cells), row(cells.map(() => "---")), row(cells)].join("\n"),
    );
    await drawn(number);
    const lines = await page.locator(".markdown tbody td").evaluateAll((all) =>
      all.map((cell) => {
        const range = cell.ownerDocument.createRange();
        range.selectNodeContents(cell);
        return range.getClientRects().length;
      }),
    );
    expect(lines).toEqual(cells.map(() => 1));
  });
});

describe("a table that scrolls only on a narrow window", () => {
  it("keeps keyboard focus when the window widens, and is a named region again when it narrows", async () => {
    const cells = ["production", "deployment", "international", "authentication"];
    const row = (of: readonly string[]) => `| ${of.join(" | ")} |`;
    const { number } = await issue(
      "A table that fits when wide",
      [row(cells), row(cells.map(() => "---")), row(cells)].join("\n"),
    );
    await page.setViewportSize({ width: 320, height: 800 });
    await drawn(number);
    const region = page.getByRole("region", { name: "Table 1" });
    await see(region).toHaveAttribute("tabindex", "0");
    await region.focus();

    await page.setViewportSize({ width: 1280, height: 800 });
    await see(region).toHaveAttribute("tabindex", "-1");
    await see(region).toBeFocused();

    await page.keyboard.press("Tab");
    const wrapper = page.locator(".markdown .table-scroll");
    await see(wrapper).not.toHaveAttribute("tabindex");
    await see(wrapper).not.toHaveAttribute("role");
    await see(wrapper).not.toHaveAttribute("aria-label");

    await page.setViewportSize({ width: 320, height: 800 });
    await see(region).toHaveAttribute("tabindex", "0");
  });
});

describe("a repository home with a long branch, a long README name and a wide table", () => {
  const wide = "wide";
  const branch = `topic/${"b".repeat(94)}`;
  const readmeName = `README.${"r".repeat(100)}`;
  const cells = Array.from({ length: 50 }, () => " ");
  const tableRow = `|${cells.join("|")}|`;
  const wideTable = [tableRow, `|${cells.map(() => "---").join("|")}|`, tableRow];

  beforeAll(async () => {
    await stack.rest("POST", "/user/repos", { name: wide });
    const { token } = await stack.rest<{ token: string }>("POST", "/user/git-tokens", {});
    const remote = `http://x-access-token:${token}@127.0.0.1:${stack.port}/${handle}/${wide}.git`;
    const work = join(stack.scratch, wide);
    await mkdir(work, { recursive: true });
    await stack.git(["init", "-q", "-b", branch, work], stack.scratch);
    await writeFile(
      join(work, readmeName),
      [
        ...wideTable,
        "",
        "| a | b |",
        "|---|---|",
        "| 1 | 2 |",
        "",
        ...wideTable,
        "",
        "After the tables.",
      ].join("\n"),
    );
    await stack.git(["add", "-A"], work);
    await stack.git(["commit", "-q", "-m", "first"], work);
    await stack.git(["push", "-q", remote, branch], work);
    await stack.rest("PATCH", `/repos/${handle}/${wide}`, { default_branch: branch });
  }, 120_000);

  async function home(width: number): Promise<void> {
    await page.setViewportSize({ width, height: 900 });
    await visit(page, `${stack.origin}/${handle}/${wide}`);
    await see(page.locator(".repo-branch code")).toHaveText(branch);
    await see(page.getByRole("heading", { name: readmeName })).toBeVisible();
    await see(page.getByRole("region", { name: "Table 1" }).locator("table")).toBeVisible();
    await see(page.getByRole("region", { name: "Table 3" }).locator("table")).toBeVisible();
    await see(page.locator(".markdown-source")).toHaveCount(0);
    await page.evaluate(
      () =>
        (globalThis as unknown as { document: { fonts: { ready: Promise<unknown> } } }).document
          .fonts.ready,
    );
  }

  it("does not scroll sideways at 320 px", async () => {
    await home(320);
    expect(await widest()).toBeLessThanOrEqual(320);
  });

  it("keeps them inside the main column at 1280 px, each wide table scrolling in its own named region", async () => {
    await home(1280);
    const markdown = page.locator(".repo-readme .markdown");
    await see(markdown.getByRole("region")).toHaveCount(2);
    for (const name of ["Table 1", "Table 3"]) {
      const region = markdown.getByRole("region", { name });
      await see(region).toHaveAttribute("tabindex", "0");
      await region.focus();
      await see(region).toBeFocused();
    }
    const narrow = markdown.locator(".table-scroll").nth(1);
    await see(narrow.locator("th").first()).toHaveText("a");
    await see(narrow).not.toHaveAttribute("role");
    await see(narrow).not.toHaveAttribute("aria-label");
    await see(narrow).not.toHaveAttribute("tabindex");
    const fit = await page.locator(".repo-home-main").evaluate((main) => {
      const box = main.getBoundingClientRect();
      const rightOf = (selector: string) => {
        const element = main.querySelector(selector);
        if (!element) throw new Error(`no ${selector}`);
        const range = main.ownerDocument.createRange();
        range.selectNodeContents(element);
        return Math.max(
          ...Array.from(range.getClientRects(), (rect: { right: number }) => rect.right),
        );
      };
      const tables = Array.from(
        main.querySelectorAll(".table-scroll"),
        (table: {
          scrollWidth: number;
          clientWidth: number;
          getBoundingClientRect(): { right: number };
        }) => ({
          right: table.getBoundingClientRect().right,
          scrolls: table.scrollWidth > table.clientWidth,
        }),
      );
      return {
        right: box.right,
        overflow: main.scrollWidth - main.clientWidth,
        branch: rightOf(".repo-branch"),
        heading: rightOf(".repo-readme > h2"),
        tables,
      };
    });
    expect(fit.overflow).toBeLessThanOrEqual(0);
    expect(fit.branch).toBeLessThanOrEqual(fit.right);
    expect(fit.heading).toBeLessThanOrEqual(fit.right);
    expect(fit.tables.map((table) => table.scrolls)).toEqual([true, false, true]);
    for (const table of fit.tables) expect(table.right).toBeLessThanOrEqual(fit.right);
  });
});
