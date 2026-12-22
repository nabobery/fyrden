// The search page in a real browser (Chromium through Playwright) against
// both Workers under one wrangler dev: the header's search box opens it,
// a query with no scope asks for one before anything is searched, the
// scope chosen beside the query is searched from the first page (the form
// works without scripts too), and the API's refusals are shown beside the
// controls that made them. Search indexing stays off here, so every search
// answers no results that may be incomplete: results themselves are the
// route tests' (apps/web/test/routes.search.test.tsx), since nothing tells
// a test when the events projected into search have arrived; their layout
// is measured here on the rows those tests draw (fixtures/search-results.txt). Six searches
// in all, within the API's ten a minute. Every page it visits is checked
// with axe for WCAG 2.x A and AA. Needs `pnpm --filter @fyrden/web build`
// first (turbo does it).
import { readFile } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accessible as axe, see, startWebStack, visit, type WebStack } from "./web-stack.js";

let stack: WebStack;
let page: Page;
const handle = "ada";
const name = "forge";

const accessible = (what: string) => axe(page, what);

beforeAll(async () => {
  stack = await startWebStack(handle);
  page = stack.page;
  const res = await fetch(`${stack.origin}/api/user/repos`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${stack.token}`,
      "Content-Type": "application/json",
      "Idempotency-Key": crypto.randomUUID(),
    },
    body: JSON.stringify({ name }),
  });
  expect(res.status, await res.text()).toBe(201);
}, 180_000);

afterAll(async () => {
  await stack?.stop();
});

const headerBox = () =>
  page.getByRole("searchbox", { name: "Search issues, pull requests and repositories" });
const query = () => page.getByRole("searchbox", { name: "Query" });
const options = () => page.locator("details.search-advanced");
async function openOptions(): Promise<void> {
  if ((await options().getAttribute("open")) === null) await options().locator("summary").click();
  await see(options()).toHaveAttribute("open", "");
}

describe("search in the web UI", () => {
  it("keeps its controls within 320 and 1280 pixels, the query and its button side by side", async () => {
    try {
      for (const width of [320, 1280]) {
        await page.setViewportSize({ width, height: 800 });
        await visit(page, `${stack.origin}/search`);
        const button = page.getByRole("button", { name: "Search", exact: true });
        await see(query()).toBeInViewport({ ratio: 1 });
        await see(button).toBeInViewport({ ratio: 1 });
        const [field, send] = await Promise.all([query().boundingBox(), button.boundingBox()]);
        expect(send?.x ?? 0, `${width}px`).toBeGreaterThan((field?.x ?? 0) + (field?.width ?? 0));
        await see(options()).not.toHaveAttribute("open");
        await see(page.getByLabel("Search for", { exact: true })).toBeHidden();
        await openOptions();
        for (const label of ["Search for", "Results a page"])
          await see(page.getByLabel(label, { exact: true })).toBeVisible();
        expect(await page.locator("html").evaluate((html) => html.scrollWidth), `${width}px`).toBe(
          width,
        );
      }
    } finally {
      await page.setViewportSize({ width: 1280, height: 720 });
    }
  });

  it("spaces its options apart, lines them up and names every kind in full, at 320, 390 and 1280 pixels", async () => {
    try {
      for (const width of [320, 390, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        await visit(page, `${stack.origin}/search`);
        await openOptions();
        await see(page.getByLabel("Order", { exact: true })).toBeVisible();
        const found = await page.locator(".search-options").evaluate((grid) => {
          type Box = { top: number; bottom: number; left: number; right: number; width: number };
          type Node = {
            children: Iterable<Node>;
            querySelector(selector: string): Node;
            getBoundingClientRect(): Box;
            cloneNode(deep: boolean): Node;
            append(node: Node): void;
            remove(): void;
            style: Record<string, string>;
            id: string;
          };
          const cells = [...(grid as unknown as Node).children].map((cell) => {
            const control = cell.querySelector("input, select");
            return {
              name: control.id,
              label: cell.querySelector("label").getBoundingClientRect(),
              control: control.getBoundingClientRect(),
            };
          });
          const problems: string[] = [];
          for (const a of cells)
            for (const b of cells) {
              if (a === b) continue;
              const sameColumn =
                a.control.left < b.control.right && b.control.left < a.control.right;
              const sameRow = a.control.top < b.control.bottom && b.control.top < a.control.bottom;
              if (sameColumn && b.label.top >= a.control.top && b.label.top - a.control.bottom < 6)
                problems.push(`${b.name} sits on ${a.name}`);
              if (sameRow && a.name < b.name && Math.abs(a.control.bottom - b.control.bottom) > 1)
                problems.push(`${a.name} and ${b.name} out of line`);
            }
          const kind = (grid as unknown as Node).querySelector("#search-type");
          const natural = kind.cloneNode(true);
          natural.id = "";
          Object.assign(natural.style, { position: "absolute", width: "auto", maxWidth: "none" });
          (grid as unknown as Node).append(natural);
          const needed = natural.getBoundingClientRect().width;
          natural.remove();
          if (kind.getBoundingClientRect().width + 0.5 < needed)
            problems.push(`Search for is cut: ${kind.getBoundingClientRect().width} < ${needed}`);
          return problems;
        });
        expect(found, `${width}px`).toEqual([]);
      }
    } finally {
      await page.setViewportSize({ width: 1280, height: 720 });
    }
  });

  it("wraps result rows and their page numbers on a phone, at 320 and 390 pixels", async () => {
    const rendered = await readFile(
      new URL("./fixtures/search-results.txt", import.meta.url),
      "utf8",
    );
    try {
      for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await visit(page, `${stack.origin}/search`);
        await page
          .getByRole("main")
          .evaluate((main, html) => main.insertAdjacentHTML("beforeend", html), rendered);
        const rows = page.getByRole("list", { name: "Results" }).getByRole("listitem");
        await see(rows).toHaveCount(3);
        const crowded = await rows.evaluateAll((items) =>
          items.flatMap((item, at) => {
            type Box = { left: number; right: number; width: number; top: number };
            type Node = {
              clientWidth: number;
              querySelector(selector: string): Node;
              getBoundingClientRect(): Box;
            };
            const { getComputedStyle } = globalThis as unknown as {
              getComputedStyle(node: unknown): { paddingLeft: string; paddingRight: string };
            };
            const row = item as unknown as Node;
            const style = getComputedStyle(row);
            const inner =
              row.clientWidth -
              Number.parseFloat(style.paddingLeft) -
              Number.parseFloat(style.paddingRight);
            const main = row.querySelector(".ruled-row-main").getBoundingClientRect();
            return main.width + 1 < inner ? [`row ${at + 1}: ${main.width} of ${inner}`] : [];
          }),
        );
        expect(crowded, `${width}px`).toEqual([]);
        const pager = page.getByRole("navigation", { name: "Result pages" });
        const tops = await pager
          .locator("ol > li")
          .evaluateAll((items) => [...new Set(items.map((li) => li.getBoundingClientRect().top))]);
        expect(tops, `${width}px: page numbers on one line`).toHaveLength(1);
        for (const name of ["Previous page", "Next page"]) {
          const box = await pager.getByRole("link", { name }).boundingBox();
          expect(box?.x ?? -1, `${width}px: ${name}`).toBeGreaterThanOrEqual(0);
          expect((box?.x ?? 0) + (box?.width ?? width), `${width}px: ${name}`).toBeLessThanOrEqual(
            width,
          );
        }
        expect(await page.locator("html").evaluate((html) => html.scrollWidth), `${width}px`).toBe(
          width,
        );
      }
    } finally {
      await page.setViewportSize({ width: 1280, height: 720 });
    }
  });

  it("draws every message tone's mark in the system's text colour, each its own shape, in forced colours", async () => {
    await visit(page, `${stack.origin}/search?q=lantern`);
    const message = page.getByRole("main").locator(".message");
    await see(message).toBeVisible();
    await page.emulateMedia({ forcedColors: "active" });
    const marks = await message
      .evaluate((real) => {
        type Style = {
          getPropertyValue(name: string): string;
          backgroundColor: string;
          borderRadius: string;
          clipPath: string;
          color: string;
          height: string;
          transform: string;
          width: string;
        };
        type Node = {
          style: Record<string, string>;
          dataset: Record<string, string>;
          remove(): void;
          cloneNode(deep: boolean): Node;
          after(node: Node): void;
        };
        const { document, getComputedStyle } = globalThis as unknown as {
          document: { body: { append(node: Node): void }; createElement(tag: string): Node };
          getComputedStyle(element: unknown, pseudo?: string): Style;
        };
        const probe = document.createElement("i");
        probe.style.forcedColorAdjust = "none";
        probe.style.color = "CanvasText";
        document.body.append(probe);
        const ink = getComputedStyle(probe).color;
        probe.remove();
        const clear = (colour: string) =>
          colour === "transparent" || /^rgba\(.*,\s*0\)$/.test(colour);
        return ["info", "success", "warning", "error"].map((tone) => {
          const copy = (real as unknown as Node).cloneNode(true);
          copy.dataset.tone = tone;
          (real as unknown as Node).after(copy);
          const mark = getComputedStyle(copy, "::before");
          const edges = ["top", "right", "bottom", "left"]
            .filter((side) => Number.parseFloat(mark.getPropertyValue(`border-${side}-width`)) > 0)
            .map((side) => mark.getPropertyValue(`border-${side}-color`));
          const ring = edges.length > 0 && edges.every((colour) => colour === ink);
          const filled = mark.backgroundColor === ink;
          const foreign = [...edges, mark.backgroundColor].filter(
            (colour) => colour !== ink && !clear(colour),
          );
          const drawn =
            Number.parseFloat(mark.width) > 0 &&
            Number.parseFloat(mark.height) > 0 &&
            (ring || filled) &&
            foreign.length === 0;
          const shape = JSON.stringify([
            ring,
            filled,
            mark.borderRadius,
            mark.transform,
            mark.clipPath,
          ]);
          copy.remove();
          return { tone, drawn, shape, foreign };
        });
      })
      .finally(() => page.emulateMedia({ forcedColors: "none" }));
    expect(marks.filter((mark) => !mark.drawn)).toEqual([]);
    expect(new Set(marks.map((mark) => mark.shape)).size).toBe(marks.length);
  });

  it("opens from the header's box and asks for a scope before searching", async () => {
    await visit(page, `${stack.origin}/`);
    await headerBox().fill("lantern");
    await headerBox().press("Enter");
    await see(page).toHaveURL(`${stack.origin}/search?q=lantern`);
    await see(page.getByRole("alert")).toContainText("Choose where to search");
    await see(query()).toHaveValue("lantern");
    await accessible("search page asking for a scope");
  });

  it("searches the scope chosen beside the query, from the first page", async () => {
    await see(options()).toHaveAttribute("open", "");
    await options().locator("summary").click();
    await see(options()).not.toHaveAttribute("open");
    await query().press("Enter");
    await see(options()).toHaveAttribute("open", "");
    await see(page.getByRole("alert")).toContainText("Choose where to search");
    await see(query()).toBeFocused();
    await query().fill("unsent edit");
    await headerBox().fill("lantern");
    await headerBox().press("Enter");
    await see(query()).toHaveValue("lantern");
    await see(options()).toHaveAttribute("open", "");
    await page.getByLabel("Scope", { exact: true }).selectOption("repo");
    await page.getByLabel("Repository (owner/name) or handle").fill(`${handle}/${name}`);
    await page.getByLabel("Results a page").fill("10");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await see(page).toHaveURL(/scope=repo&scope_value=ada%2Fforge/);
    expect(new URL(page.url()).searchParams.get("per_page")).toBe("10");
    expect(new URL(page.url()).searchParams.has("page")).toBe(false);
    await see(page.getByRole("status")).toHaveText("No results.");
    await see(page.getByText("Results may be missing")).toBeVisible();
    await see(query()).toHaveValue("lantern");
    await accessible("search results that may be incomplete");
  });

  it("starts again from the first page when the form is sent, without scripts", async () => {
    const context = await page
      .context()
      .browser()
      ?.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState() });
    if (!context) throw new Error("no browser");
    try {
      const plain = await context.newPage();
      await plain.goto(
        `${stack.origin}/search?q=lantern&type=issues&scope=repo&scope_value=ada%2Fforge&page=3&per_page=10`,
      );
      await see(plain.getByRole("link", { name: "Previous page" })).toHaveAttribute(
        "href",
        /page=2&per_page=10/,
      );
      await plain.getByRole("searchbox", { name: "Query" }).fill("lantern dims");
      await plain.getByRole("button", { name: "Search", exact: true }).click();
      await see(plain).toHaveURL(/q=lantern\+dims/);
      const url = new URL(plain.url());
      expect(url.searchParams.has("page")).toBe(false);
      expect(url.searchParams.get("scope_value")).toBe("ada/forge");
      await see(plain.getByRole("status")).toHaveText("No results.");
    } finally {
      await context.close();
    }
  });

  it("shows each refusal beside the controls that made it", async () => {
    await visit(page, `${stack.origin}/`);
    await headerBox().fill(`lantern repo:${handle}/missing`);
    await headerBox().press("Enter");
    await see(page.getByRole("alert")).toHaveText("No such repository, or you cannot read it.");
    await see(query()).toHaveValue(`lantern repo:${handle}/missing`);
    await accessible("refused search");
    await visit(
      page,
      `${stack.origin}/search?q=&type=repositories&scope=user&scope_value=${handle}`,
    );
    await see(page.getByRole("alert")).toContainText("needs words to match");
    await see(options()).toHaveAttribute("open", "");
    await see(page.getByLabel("Search for")).toHaveValue("repositories");
    await visit(page, `${stack.origin}/search?q=${encodeURIComponent("日本 repo:ada/forge")}`);
    await see(page.getByRole("alert")).toContainText("text search cannot match");
    await see(options()).not.toHaveAttribute("open");
    await openOptions();
    await page.getByLabel("Scope", { exact: true }).selectOption("repo");
    await page.getByLabel("Repository (owner/name) or handle").fill(`${handle} org:other`);
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await see(page.getByRole("alert")).toHaveText("The scope must be a repository as owner/name.");
    expect(stack.refused).toEqual([]);
  });
});
