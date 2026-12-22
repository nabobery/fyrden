// The inbox and how one hears of a repository or a thread, in a real
// browser against both Workers: the inbox opens from the header and its
// digests from its tabs, a repository is watched and the choice read
// back, a thread unsubscribed and read back, each page checked with axe
// for WCAG 2.x A and AA. Needs `pnpm --filter @fyrden/web build` first
// (turbo does it).
import type { Locator, Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eventually } from "./forge.js";
import {
  accessible as axe,
  see,
  startWebStack,
  statusOf,
  visit,
  type WebStack,
} from "./web-stack.js";

let stack: WebStack;
let page: Page;
const handle = "ada";
const name = "inbox";
const HOSTILE = "<img src=x onerror=window.pwned=1> crash";

const accessible = (what: string) => axe(page, what);

beforeAll(async () => {
  stack = await startWebStack(handle);
  page = stack.page;
  await stack.rest("POST", "/user/repos", { name });
  await stack.rest("POST", `/repos/${handle}/${name}/issues`, { title: HOSTILE });
}, 180_000);

afterAll(async () => {
  await stack?.stop();
});

describe("the inbox and notification choices", () => {
  it("opens the inbox from the header", async () => {
    await visit(page, `${stack.origin}/`);
    await page.getByRole("link", { name: "Inbox", exact: true }).click();
    await see(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
    await see(page.getByText("Nothing here.")).toBeVisible();
    await page.getByRole("link", { name: "All" }).click();
    await see(page.getByRole("link", { name: "All" })).toHaveAttribute("aria-current", "page");
    await accessible("inbox");
  });

  it("keeps the inbox and its header legible in forced colours", async () => {
    await visit(page, `${stack.origin}/notifications`);
    try {
      await page.emulateMedia({ forcedColors: "active" });
      await accessible("inbox in forced colours");
      await page.locator("header.site details.account-menu > summary").click();
      await see(page.locator("header.site details.account-menu")).toHaveAttribute("open", "");
      await accessible("inbox in forced colours, the account menu open");
    } finally {
      await page.emulateMedia({ forcedColors: null });
    }
  });

  it("opens the digests of watched repositories, and says when a digest no longer shows", async () => {
    await visit(page, `${stack.origin}/notifications`);
    await page.getByRole("link", { name: "Digests" }).click();
    await see(page.getByRole("link", { name: "Digests" })).toHaveAttribute("aria-current", "page");
    await see(page.getByText("Nothing here.")).toBeVisible();
    await accessible("digests");
    const { id } = await stack.rest<{ id: string }>("GET", `/repos/${handle}/${name}`);
    await visit(page, `${stack.origin}/notifications/digests/${id}/issue/1992491/1`);
    await see(page.getByText("This digest no longer shows")).toBeVisible();
    await accessible("a digest no longer shown");
    for (const width of [320, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      for (const path of [
        "/notifications/digests",
        `/notifications/digests/${id}/issue/1992491/1`,
      ]) {
        await visit(page, `${stack.origin}${path}`);
        const tabs = page.getByRole("navigation", { name: "Inbox" });
        await see(tabs.getByRole("link", { name: "Digests" })).toHaveAttribute(
          "aria-current",
          "page",
        );
        await see(tabs.getByRole("link", { name: "Participating" })).toBeInViewport();
        expect(
          await page.locator("html").evaluate((html) => html.scrollWidth),
          `${path} at ${width}px`,
        ).toBe(width);
      }
    }
    await page.setViewportSize({ width: 1280, height: 800 });
  });

  it("shows a thread another person notified it of, inert, opens it, and marks it read and done", async () => {
    const bo = await stack.rest<{ id: string }>("POST", "/admin/users", { handle: "bo" });
    const { token } = await stack.rest<{ token: string }>("POST", `/admin/users/${bo.id}/tokens`, {
      type: "pat",
      scopes: [],
      expires_in_days: 1,
    });
    await stack.rest("PUT", `/repos/${handle}/${name}/collaborators/bo`, { permission: "push" });
    await stack.rest(
      "POST",
      `/repos/${handle}/${name}/issues/1/comments`,
      { body: `@${handle} have a look` },
      token,
    );
    // Delivered through the events queue to ada's feed.
    await expect
      .poll(
        async () =>
          (await stack.rest<{ notifications: unknown[] }>("GET", "/notifications")).notifications
            .length,
        { timeout: 60_000, interval: 500 },
      )
      .toBe(1);
    await visit(page, `${stack.origin}/notifications`);
    const row = page.getByRole("listitem").filter({ hasText: "crash" });
    await see(row.getByText("Mentioned")).toBeVisible();
    expect(await page.evaluate(() => (globalThis as { pwned?: unknown }).pwned)).toBeUndefined();
    await accessible("inbox with a thread");
    await row.getByRole("link", { name: /crash/ }).click();
    await see(page).toHaveURL(`${stack.origin}/${handle}/${name}/issues/1`);
    for (const width of [320, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await visit(page, `${stack.origin}/notifications`);
      const thread = page.getByRole("list", { name: "Notifications" }).getByRole("listitem");
      await see(thread).toHaveCount(1);
      await see(thread.getByText("Unread", { exact: true })).toBeVisible();
      await see(thread.getByText("Issue", { exact: true })).toBeVisible();
      await see(thread.getByRole("button", { name: /^Mark read:/ })).toBeInViewport();
      await see(thread.getByRole("button", { name: /^Done:/ })).toBeInViewport();
      await see(page.getByRole("button", { name: "Mark all read" })).toBeInViewport();
      expect(await page.locator("html").evaluate((html) => html.scrollWidth), `${width}px`).toBe(
        width,
      );
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await visit(page, `${stack.origin}/notifications`);
    await page.getByRole("button", { name: /^Mark read:/ }).click();
    await see(statusOf(page)).toHaveText("Marked read.");
    await see(page.getByText("Nothing here.")).toBeVisible();
    await visit(page, `${stack.origin}/notifications?tab=all`);
    await page.getByRole("button", { name: /^Done:/ }).click();
    await see(statusOf(page)).toContainText("Marked done");
    await see(page.getByText("Nothing here.")).toBeVisible();
  });

  it("watches a repository, and reads the choice back", async () => {
    await visit(page, `${stack.origin}/${handle}/${name}`);
    await page.getByRole("link", { name: "Watch" }).click();
    await see(page.getByLabel("Participating")).toBeChecked();
    await page.getByLabel("Watching").check();
    await page.getByRole("button", { name: "Save" }).click();
    await see(statusOf(page)).toHaveText("Saved.");
    await visit(page, `${stack.origin}/${handle}/${name}/watching`);
    await see(page.getByLabel("Watching")).toBeChecked();
    await see(page.locator("label", { hasText: /^Watching$/ })).toHaveCSS("font-weight", "500");
    await accessible("watching");
  });

  it("unsubscribes from a thread with a hostile title, inert, and reads it back", async () => {
    await visit(page, `${stack.origin}/${handle}/${name}/issues/1`);
    await page.getByRole("link", { name: "How you hear of it" }).click();
    await see(page.getByRole("heading", { name: /crash/ })).toBeVisible();
    await page.getByLabel("Unsubscribed").check();
    await page.getByRole("button", { name: "Save" }).click();
    await see(statusOf(page)).toHaveText("Saved.");
    await visit(page, `${stack.origin}/${handle}/${name}/issues/1/subscription`);
    await see(page.getByLabel("Unsubscribed")).toBeChecked();
    await see(page.locator("label", { hasText: /^Unsubscribed$/ })).toHaveCSS("font-weight", "400");
    expect(await page.evaluate(() => (globalThis as { pwned?: unknown }).pwned)).toBeUndefined();
    await accessible("thread notifications");
  });

  it("keeps a thread's buttons in their column beside a 256-character title, unread and read, at 768 and 1280 pixels", async () => {
    const title = "W".repeat(256);
    const cy = await stack.rest<{ id: string }>("POST", "/admin/users", { handle: "cy" });
    const { token } = await stack.rest<{ token: string }>("POST", `/admin/users/${cy.id}/tokens`, {
      type: "pat",
      scopes: [],
      expires_in_days: 1,
    });
    await stack.rest("PUT", `/repos/${handle}/${name}/collaborators/cy`, { permission: "push" });
    const issue = await stack.rest<{ number: number }>("POST", `/repos/${handle}/${name}/issues`, {
      title,
    });
    await stack.rest(
      "POST",
      `/repos/${handle}/${name}/issues/${issue.number}/comments`,
      { body: `@${handle} have a look` },
      token,
    );
    const thread = await eventually("the long thread in ada's inbox", async () =>
      (
        await stack.rest<{ notifications: { id: string; subject: { title: string } }[] }>(
          "GET",
          "/notifications?all=true",
        )
      ).notifications.find((t) => t.subject.title === title),
    );
    const row = page
      .getByRole("list", { name: "Notifications" })
      .getByRole("listitem")
      .filter({ hasText: title });
    for (const width of [768, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await visit(page, `${stack.origin}/notifications?tab=all`);
      await see(row.getByText("Unread", { exact: true })).toBeVisible();
      await see(row.getByRole("button", { name: /^Mark read:/ })).toBeVisible();
      await see(row.getByRole("button", { name: /^Done:/ })).toBeVisible();
      expect(await spills(row), `unread, ${width}px`).toEqual([]);
    }
    await stack.rest("PATCH", `/notifications/threads/${encodeURIComponent(thread.id)}`);
    for (const width of [768, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await visit(page, `${stack.origin}/notifications?tab=all`);
      await see(row.getByRole("button", { name: /^Done:/ })).toBeVisible();
      await see(row.getByText("Unread", { exact: true })).toHaveCount(0);
      expect(await spills(row), `read, ${width}px`).toEqual([]);
    }
    await page.setViewportSize({ width: 1280, height: 800 });
  });

  it("tells an unread thread's filled mark from a read thread's ring in forced colours", async () => {
    const di = await stack.rest<{ id: string }>("POST", "/admin/users", { handle: "di" });
    const { token } = await stack.rest<{ token: string }>("POST", `/admin/users/${di.id}/tokens`, {
      type: "pat",
      scopes: [],
      expires_in_days: 1,
    });
    await stack.rest("PUT", `/repos/${handle}/${name}/collaborators/di`, { permission: "push" });
    const issue = await stack.rest<{ number: number }>("POST", `/repos/${handle}/${name}/issues`, {
      title: "Unread beside read",
    });
    await stack.rest(
      "POST",
      `/repos/${handle}/${name}/issues/${issue.number}/comments`,
      { body: `@${handle} have a look` },
      token,
    );
    const thread = await eventually("the new thread in ada's inbox", async () =>
      (
        await stack.rest<{ notifications: { id: string; subject: { title: string } }[] }>(
          "GET",
          "/notifications",
        )
      ).notifications.find((t) => t.subject.title === "Unread beside read"),
    );
    const mark = page
      .getByRole("list", { name: "Notifications" })
      .getByRole("listitem")
      .filter({ hasText: "Unread beside read" })
      .locator(".inbox-mark");
    const forced = async (unread: boolean) => {
      await visit(page, `${stack.origin}/notifications?tab=all`);
      await see(mark).toHaveAttribute("data-unread", String(unread));
      await page.emulateMedia({ forcedColors: "active" });
      return markIn(mark).finally(() => page.emulateMedia({ forcedColors: "none" }));
    };
    const unread = await forced(true);
    await stack.rest("PATCH", `/notifications/threads/${encodeURIComponent(thread.id)}`);
    expect([unread, await forced(false)]).toEqual([
      { size: true, ring: true, filled: true },
      { size: true, ring: true, filled: false },
    ]);
  });

  it("wraps a digest's title naming a long repository at 320 and 1280 pixels", async () => {
    const { id } = await stack.rest<{ id: string }>("GET", `/repos/${handle}/${name}`);
    const title = `Pull request activity in ${handle}/${"W".repeat(100)}`;
    for (const width of [320, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await visit(page, `${stack.origin}/notifications/digests/${id}/issue/1992491/1`);
      await page
        .getByRole("heading", { level: 1 })
        .evaluate((heading, text) => heading.replaceChildren(text), title);
      await see(page.getByRole("heading", { level: 1, name: title })).toBeVisible();
      expect(await page.locator("html").evaluate((html) => html.scrollWidth), `${width}px`).toBe(
        width,
      );
    }
    await page.setViewportSize({ width: 1280, height: 800 });
  });
});

async function spills(row: Locator): Promise<string[]> {
  return row.evaluate((li) => {
    const main = li.querySelector(".ruled-row-main")?.getBoundingClientRect();
    const meta = li.querySelector(".ruled-row-meta");
    const column = meta?.getBoundingClientRect();
    const edge = li.getBoundingClientRect();
    if (!main || !meta || !column) return ["no title or meta"];
    const found: string[] = [];
    if (main.right > column.left) found.push("the title runs into the meta");
    if (column.right > edge.right) found.push("the meta leaves the row");
    for (const button of meta.querySelectorAll("button")) {
      const at = button.getBoundingClientRect();
      if (at.left < column.left || at.right > column.right)
        found.push(`${button.textContent} leaves the meta`);
    }
    return found;
  });
}

async function markIn(mark: Locator): Promise<{ size: boolean; ring: boolean; filled: boolean }> {
  return mark.evaluate((element) => {
    type Node = { style: Record<string, string>; remove(): void };
    const { document, getComputedStyle } = globalThis as unknown as {
      document: { body: { append(node: Node): void }; createElement(tag: string): Node };
      getComputedStyle(element: unknown): {
        backgroundColor: string;
        borderTopColor: string;
        borderTopWidth: string;
        color: string;
      };
    };
    const probe = document.createElement("i");
    probe.style.forcedColorAdjust = "none";
    probe.style.color = "CanvasText";
    document.body.append(probe);
    const text = getComputedStyle(probe).color;
    probe.remove();
    const style = getComputedStyle(element);
    const box = element.getBoundingClientRect();
    return {
      size: box.width > 0 && box.height > 0,
      ring: Number.parseFloat(style.borderTopWidth) > 0 && style.borderTopColor === text,
      filled: style.backgroundColor === text,
    };
  });
}
