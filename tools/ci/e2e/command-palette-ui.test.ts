// Needs `pnpm --filter @fyrden/web build` first (turbo does it).

import type { Page, Route } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  accessible,
  route,
  see,
  startWebStack,
  unroute,
  visit,
  type WebStack,
} from "./web-stack.js";

let stack: WebStack;
let page: Page;
const REPO = "/ada/palette";

const opener = (on: Page = page) => on.getByRole("button", { name: "Go to a page" });
const dialog = (on: Page = page) => on.getByRole("dialog", { name: "Go to a page" });
const box = () => dialog().getByRole("combobox", { name: "Page or search" });
const options = () => dialog().getByRole("option");
const active = () => dialog().locator('[role="option"][aria-selected="true"]');
const finder = () => page.getByRole("dialog", { name: "Go to file" });

async function openByKey(): Promise<void> {
  await see(opener()).toBeVisible();
  await page.keyboard.press("ControlOrMeta+k");
  await see(dialog()).toBeVisible();
  await see(box()).toBeFocused();
}

beforeAll(async () => {
  stack = await startWebStack("ada");
  page = stack.page;
  await stack.rest("POST", "/user/repos", { name: "palette" });
  await stack.rest("POST", "/user/repos", { name: "_" });
  await stack.rest("PUT", "/repos/ada/palette/contents/README.md", {
    message: "add README.md",
    content: btoa("# Palette\n"),
  });
}, 180_000);

afterAll(async () => {
  await stack?.stop();
});

describe("the command palette", () => {
  it("opens search without scripts", async () => {
    const context = await page
      .context()
      .browser()
      ?.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState() });
    if (!context) throw new Error("no browser");
    try {
      const plain = await context.newPage();
      await plain.goto(`${stack.origin}/`);
      await plain.getByRole("button", { name: "Go to a page" }).click();
      await see(plain).toHaveURL(/\/search\??$/);
    } finally {
      await context.close();
    }
  });

  it("opens search when the palette chunk is unavailable", async () => {
    const { page: fresh, close } = await stack.open({
      storageState: await page.context().storageState(),
    });
    try {
      let blocked = false;
      await route(fresh, /\/assets\/palette-dialog-[^/]+\.js$/, (chunk) => {
        blocked = true;
        return chunk.abort();
      });
      await visit(fresh, `${stack.origin}/`);
      await opener(fresh).click();
      await see(fresh).toHaveURL(/\/search\??$/);
      expect(blocked).toBe(true);
    } finally {
      await close();
    }
  });

  it("opens from its button with the site's pages, and goes to one chosen with the arrows", async () => {
    await visit(page, `${stack.origin}/`);
    await see(dialog()).toHaveCount(0);
    await opener().click();
    await see(dialog()).toBeVisible();
    await see(box()).toBeFocused();
    expect(await options().locator(".command-palette-label").allTextContents()).toEqual([
      "Repositories",
      "Inbox",
      "Agents",
      "Search",
      "Organizations",
      "Tokens",
    ]);
    await see(active()).toContainText("Repositories");
    await page.keyboard.press("ArrowUp");
    await see(active()).toContainText("Tokens");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await see(active()).toContainText("Inbox");
    await see(box()).toHaveAttribute("aria-activedescendant", "command-palette-option-1");
    await page.keyboard.press("Enter");
    await see(page).toHaveURL(`${stack.origin}/notifications`);
    await see(dialog()).toHaveCount(0);
  });

  it("opens and closes with Ctrl+K or ⌘K, from a text field too, and closes on Escape", async () => {
    await visit(page, `${stack.origin}/`);
    await page.getByRole("searchbox", { name: /Search issues/ }).focus();
    await openByKey();
    await page.keyboard.press("ControlOrMeta+k");
    await see(dialog()).toHaveCount(0);
    await openByKey();
    await page.keyboard.type("tok");
    await page.keyboard.press("Escape");
    await see(dialog()).toHaveCount(0);
    await openByKey();
    await see(box()).toHaveValue("");
  });

  it("keeps a reopened palette when the previous dialog delivers its close event", async () => {
    await visit(page, `${stack.origin}/`);
    await openByKey();
    await box().fill("old query");
    await dialog().evaluate((previous) => {
      const doc = previous.ownerDocument;
      previous.close();
      const apple = /Mac|iPhone|iPad/.test(navigator.platform);
      doc.dispatchEvent(
        new doc.defaultView.KeyboardEvent("keydown", { key: "k", ctrlKey: !apple, metaKey: apple }),
      );
      previous.dispatchEvent(new Event("close"));
    });
    await see(box()).toBeFocused();
    await see(box()).toHaveValue("");
    await page.keyboard.press("Escape");
    await see(dialog()).toHaveCount(0);
  });

  it("closes on a press outside it", async () => {
    await visit(page, `${stack.origin}/`);
    await opener().click();
    await see(dialog()).toBeVisible();
    await box().click();
    await see(dialog()).toBeVisible();
    const size = page.viewportSize();
    await page.mouse.click(4, (size?.height ?? 600) - 4);
    await see(dialog()).toHaveCount(0);
    await see(page).toHaveURL(`${stack.origin}/`);
  });

  it("filters as one types, then offers a search for it", async () => {
    await visit(page, `${stack.origin}/`);
    await openByKey();
    await page.keyboard.type("org");
    expect(await options().locator(".command-palette-label").allTextContents()).toEqual([
      "Organizations",
      "Search for “org”",
    ]);
    await box().fill("zebra crossing");
    await see(options()).toHaveCount(1);
    await page.keyboard.press("Enter");
    await see(page).toHaveURL(`${stack.origin}/search?q=zebra+crossing`);
  });

  it("opens from its button by keyboard, advertising this system's key", async () => {
    await visit(page, `${stack.origin}/`);
    const apple = await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform));
    await see(opener()).toHaveAttribute("aria-keyshortcuts", apple ? "Meta+K" : "Control+K");
    await opener().focus();
    await page.keyboard.press("Space");
    await see(box()).toBeFocused();
    await page.keyboard.press("Escape");
    await see(opener()).toBeFocused();
  });

  it("closes when the page changes under it, and lists the new page's choices next time", async () => {
    await visit(page, `${stack.origin}${REPO}`);
    await page.evaluate(() => {
      (globalThis as unknown as { sameDocument: boolean }).sameDocument = true;
    });
    await page
      .getByRole("navigation", { name: "Repository" })
      .getByRole("link", { name: "Issues" })
      .click();
    await see(page).toHaveURL(`${stack.origin}${REPO}/issues`);
    await openByKey();
    await see(options().filter({ hasText: "Go to file" })).toHaveCount(0);
    await page.goBack();
    await see(dialog()).toHaveCount(0);
    await see(page).toHaveURL(`${stack.origin}${REPO}`);
    expect(
      await page.evaluate(
        () => (globalThis as unknown as { sameDocument?: boolean }).sameDocument === true,
      ),
    ).toBe(true);
    await openByKey();
    await see(options().filter({ hasText: "Go to file" })).toHaveCount(1);
  });

  it("is the same button, keeping focus, before and after scripts take the page over", async () => {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    await route(page, "**/assets/*.js", async (held: Route) => {
      await released;
      await held.continue();
    });
    try {
      await page.goto(`${stack.origin}/`, { waitUntil: "commit" });
      await opener().focus();
      await see(opener()).not.toHaveAttribute("aria-keyshortcuts");
      await see(page.locator("html[data-hydrated]")).toHaveCount(0);
      release();
      await page.locator("html[data-hydrated]").waitFor({ state: "attached" });
      await see(opener()).toHaveAttribute("aria-keyshortcuts", /^(Meta|Control)\+K$/);
      await see(opener()).toBeFocused();
    } finally {
      release();
      await unroute(page, "**/assets/*.js");
    }
  });

  it("opens a repository named _ from its ref lists' Code tab and its own Code entry", async () => {
    await visit(page, `${stack.origin}/ada/_/branches`);
    await page
      .getByRole("navigation", { name: "Repository" })
      .getByRole("link", { name: "Code" })
      .click();
    await see(page).toHaveURL(`${stack.origin}/ada/%5F`);
    await see(page.locator(".repo-head h1")).toHaveText(/ada\s*\/\s*_/);
    await see(page.getByText("Error 500")).toHaveCount(0);
    await visit(page, `${stack.origin}/ada/_/tags`);
    await openByKey();
    await page.keyboard.press("Enter");
    await see(page).toHaveURL(`${stack.origin}/ada/%5F`);
    await see(page.locator(".repo-head h1")).toHaveText(/ada\s*\/\s*_/);
  });

  it("offers the repository's pages on a repository, and its search", async () => {
    await visit(page, `${stack.origin}${REPO}`);
    await openByKey();
    const labels = await options().locator(".command-palette-label").allTextContents();
    expect(labels.slice(0, 11)).toEqual([
      "Code",
      "Issues",
      "Pull requests",
      "Actions",
      "Releases",
      "Branches",
      "Tags",
      "Agents",
      "Settings",
      "Compare",
      "Go to file",
    ]);
    await page.keyboard.type("pull");
    await see(active()).toContainText("Pull requests");
    await page.keyboard.press("Enter");
    await see(page).toHaveURL(`${stack.origin}${REPO}/pulls`);
    await openByKey();
    await page.keyboard.type("bug");
    await options().filter({ hasText: "Search ada/palette for" }).click();
    await see(page).toHaveURL(`${stack.origin}/search?q=repo%3Aada%2Fpalette+bug`);
  });

  it("opens the page's own Go to file, and leaves Ctrl+K alone while that is open", async () => {
    await visit(page, `${stack.origin}${REPO}`);
    await openByKey();
    await page.keyboard.type("file");
    await see(active()).toContainText("Go to file");
    await page.keyboard.press("Enter");
    await see(dialog()).toHaveCount(0);
    await see(finder()).toBeVisible();
    await page.keyboard.press("ControlOrMeta+k");
    await see(dialog()).toHaveCount(0);
    await see(finder()).toBeVisible();
    await page.keyboard.press("Escape");
    await see(finder()).toBeHidden();
    await visit(page, `${stack.origin}${REPO}/issues`);
    await openByKey();
    await see(options().filter({ hasText: "Go to file" })).toHaveCount(0);
  });

  it("turns the t and w shortcuts off and on", async () => {
    await visit(page, `${stack.origin}${REPO}`);
    await openByKey();
    const use = dialog().getByRole("checkbox", { name: /Use the t .* and w .* shortcuts/ });
    await see(use).toBeChecked();
    await use.uncheck();
    await page.keyboard.press("Escape");
    await page.keyboard.press("t");
    await see(finder()).toBeHidden();
    await see(page.getByRole("link", { name: "Go to file" })).not.toHaveAttribute(
      "aria-keyshortcuts",
    );
    await openByKey();
    await use.check();
    await page.keyboard.press("Escape");
    await page.keyboard.press("t");
    await see(finder()).toBeVisible();
  });

  it("has no axe finding while open, and fits 390 and 320 px", async () => {
    await visit(page, `${stack.origin}${REPO}`);
    await openByKey();
    await accessible(page, "command palette");
    const before = page.viewportSize();
    try {
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 700 });
        await visit(page, `${stack.origin}${REPO}`);
        const button = await opener().boundingBox();
        expect(button?.width, `${width}px`).toBeGreaterThanOrEqual(24);
        expect(button?.height, `${width}px`).toBeGreaterThanOrEqual(24);
        await opener().click();
        const shown = await dialog().boundingBox();
        expect((shown?.x ?? -1) >= 0 && (shown?.x ?? 0) + (shown?.width ?? 0) <= width).toBe(true);
        expect(await page.locator("html").evaluate((html) => html.scrollWidth)).toBe(width);
        await page.keyboard.press("Escape");
      }
    } finally {
      if (before) await page.setViewportSize(before);
    }
  });
});
