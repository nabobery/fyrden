// Needs `pnpm --filter @fyrden/web build` first (turbo does it).
import type { Locator, Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accessibleInEveryTheme, see, startWebStack, visit, type WebStack } from "./web-stack.js";

let stack: WebStack;
let page: Page;
const PAGES = ["Secrets", "Variables", "Runners"];

async function ok<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${stack.origin}/api${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${stack.token}`,
      ...(method !== "GET" && {
        "Content-Type": "application/json",
        "Idempotency-Key": crypto.randomUUID(),
      }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  expect(res.status, `${method} ${path}: ${text}`).toBeLessThan(300);
  return (text ? JSON.parse(text) : undefined) as T;
}

async function signedInAs(login: string) {
  const user = await ok<{ id: string }>("POST", "/admin/users", { handle: login });
  const { token } = await ok<{ token: string }>("POST", `/admin/users/${user.id}/tokens`, {
    type: "pat",
    scopes: [],
    expires_in_days: 1,
  });
  return stack.signedIn(token);
}

const accountMenu = (on: Page) => on.locator("header.site details.account-menu");
const siteLink = (on: Page) =>
  on.getByRole("navigation", { name: "Account" }).getByRole("link", { name: "Organizations" });

async function organizationsLink(on: Page): Promise<Locator> {
  await accountMenu(on).locator("summary").click();
  await see(accountMenu(on)).toHaveAttribute("open", "");
  return siteLink(on);
}
const row = (on: Page, org: string) =>
  on
    .getByRole("list", { name: "Organizations", exact: true })
    .getByRole("listitem")
    .filter({ has: on.getByText(org, { exact: true }) });

async function tabTo(on: Page, target: Locator): Promise<void> {
  for (let presses = 0; presses < 40; presses++) {
    await on.keyboard.press("Tab");
    if ((await target.and(on.locator(":focus")).count()) > 0) return;
  }
  throw new Error("no Tab reaches it");
}

beforeAll(async () => {
  stack = await startWebStack("ada", {
    vars: { FYRDEN_CI_RUNNERS: "on", FYRDEN_CI_FLEET: "100" },
  });
  page = stack.page;
}, 180_000);

afterAll(async () => {
  await stack?.stop();
});

describe("the viewer's organizations", () => {
  it("are none at first", async () => {
    await visit(page, `${stack.origin}/`);
    await (await organizationsLink(page)).click();
    await see(page).toHaveURL(`${stack.origin}/settings/organizations`);
    await see(page.getByRole("heading", { name: "Your organizations" })).toBeVisible();
    await see(page.getByText("You are not a member of any organization.")).toBeVisible();
    await accessibleInEveryTheme(page, "organizations, none");
  });

  it("lead an owner of no repository to each settings page, by keyboard", async () => {
    await ok("POST", "/admin/organizations", { login: "acme", admin: "ada" });
    for (const name of PAGES) {
      await visit(page, `${stack.origin}/`);
      await tabTo(page, accountMenu(page).locator("summary"));
      await page.keyboard.press("Enter");
      await see(accountMenu(page)).toHaveAttribute("open", "");
      await tabTo(page, siteLink(page));
      await page.keyboard.press("Enter");
      await see(row(page, "acme").getByText("Owner", { exact: true })).toBeVisible();
      const link = page.getByRole("link", { name: `acme: ${name}` });
      await tabTo(page, link);
      await page.keyboard.press("Enter");
      await see(
        page
          .getByRole("navigation", { name: "Organization settings" })
          .getByRole("link", { name, exact: true }),
      ).toHaveAttribute("aria-current", "page");
      await see(page.getByRole("heading", { name: "acme", level: 1 })).toBeVisible();
    }
    await visit(page, `${stack.origin}/settings/organizations`);
    await accessibleInEveryTheme(page, "organizations, an owner's");
  });

  it("fit a phone's width, however long a name is", async () => {
    const longest = "w".repeat(39);
    await ok("POST", "/admin/organizations", { login: longest, admin: "ada" });
    const before = page.viewportSize();
    await page.setViewportSize({ width: 375, height: 800 });
    try {
      await visit(page, `${stack.origin}/settings/organizations`);
      await see(row(page, longest)).toBeVisible();
      expect(await page.locator("html").evaluate((html) => html.scrollWidth)).toBe(375);
      await accessibleInEveryTheme(page, "organizations, a phone's");
    } finally {
      if (before) await page.setViewportSize(before);
    }
  });

  it("lead there without JavaScript", async () => {
    const context = await page
      .context()
      .browser()
      ?.newContext({ javaScriptEnabled: false, storageState: await page.context().storageState() });
    if (!context) throw new Error("no browser");
    try {
      const plain = await context.newPage();
      for (const name of PAGES) {
        await plain.goto(`${stack.origin}/`);
        await (await organizationsLink(plain)).click();
        await plain.getByRole("link", { name: `acme: ${name}` }).click();
        await see(
          plain
            .getByRole("navigation", { name: "Organization settings" })
            .getByRole("link", { name, exact: true }),
        ).toHaveAttribute("aria-current", "page");
      }
    } finally {
      await context.close();
    }
  });

  it("show a member their role and no settings page, and go when they are removed", async () => {
    const cy = await signedInAs("cy");
    try {
      await ok("PUT", "/orgs/acme/memberships/cy", { role: "member" });
      await (await organizationsLink(cy.page)).click();
      await see(row(cy.page, "acme").getByText("Member", { exact: true })).toBeVisible();
      await see(cy.page.getByRole("main").getByRole("link")).toHaveCount(1);
      await see(cy.page.getByRole("main").getByRole("link", { name: "acme" })).toHaveAttribute(
        "href",
        "/acme",
      );
      await accessibleInEveryTheme(cy.page, "organizations, a member's");
      await ok("DELETE", "/orgs/acme/memberships/cy");
      await visit(cy.page, `${stack.origin}/settings/organizations`);
      await see(cy.page.getByText("You are not a member of any organization.")).toBeVisible();
    } finally {
      await cy.close();
    }
  });

  it("ask someone signed out to sign in", async () => {
    const context = await page.context().browser()?.newContext();
    if (!context) throw new Error("no browser");
    try {
      const anyone = await context.newPage();
      await anyone.goto(`${stack.origin}/settings/organizations`);
      await see(anyone).toHaveURL(/\/auth\/sign-in\?return_to=%2Fsettings%2Forganizations/);
      await anyone.goto(`${stack.origin}/`);
      await see(siteLink(anyone)).toHaveCount(0);
      await see(accountMenu(anyone)).toHaveCount(0);
    } finally {
      await context.close();
    }
  });
});

describe("an organization's page", () => {
  const notFound = async (on: Page, path: string) => {
    const answer = await on.goto(`${stack.origin}${path}`);
    expect(answer?.status(), path).toBe(404);
    const main = on.getByRole("main");
    await see(main.getByRole("heading", { level: 1, name: "Not found" })).toBeVisible();
    return main.innerText();
  };

  it("shows an owner its repositories, members, teams and settings", async () => {
    await ok("POST", "/orgs/acme/repos", { name: "tiles" });
    await ok("POST", "/orgs/acme/teams", { name: "Core" });
    await visit(page, `${stack.origin}/settings/organizations`);
    await row(page, "acme").getByRole("link", { name: "acme", exact: true }).click();
    await see(page).toHaveURL(`${stack.origin}/acme`);
    await see(page.getByRole("heading", { level: 1, name: "acme" })).toBeVisible();
    await see(page.getByText("You are an owner")).toBeVisible();
    const repos = page.getByRole("list", { name: "Repositories" });
    await repos.getByRole("link", { name: "tiles" }).click();
    await see(page).toHaveURL(`${stack.origin}/acme/tiles`);
    await visit(page, `${stack.origin}/acme`);
    await see(page.getByRole("list", { name: "Members" }).getByText("ada")).toBeVisible();
    await see(page.getByRole("list", { name: "Teams" }).getByText("Core")).toBeVisible();
    const settings = page.getByRole("navigation", { name: "Settings", exact: true });
    for (const name of ["Actions", ...PAGES])
      await see(settings.getByRole("link", { name, exact: true })).toBeVisible();
    await settings.getByRole("link", { name: "Runners", exact: true }).click();
    await see(page).toHaveURL(`${stack.origin}/settings/orgs/acme/runners`);
    await visit(page, `${stack.origin}/acme`);
    await accessibleInEveryTheme(page, "an organization's page, an owner's");
  });

  it("fits 390 and 320 px", async () => {
    const before = page.viewportSize();
    try {
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 800 });
        await visit(page, `${stack.origin}/acme`);
        await see(page.getByRole("heading", { level: 1, name: "acme" })).toBeVisible();
        expect(await page.locator("html").evaluate((html) => html.scrollWidth)).toBe(width);
      }
      await accessibleInEveryTheme(page, "an organization's page, 320 px");
    } finally {
      if (before) await page.setViewportSize(before);
    }
  });

  it("shows a member no settings, and is the same 404 as a missing one once they leave", async () => {
    const dee = await signedInAs("dee");
    try {
      await ok("PUT", "/orgs/acme/memberships/dee", { role: "member" });
      await visit(dee.page, `${stack.origin}/acme`);
      await see(dee.page.getByText("You are a member")).toBeVisible();
      await see(dee.page.getByText("Owners only.")).toBeVisible();
      await see(dee.page.getByRole("link", { name: "Runners" })).toHaveCount(0);
      await see(dee.page.getByRole("list", { name: "Repositories" })).toContainText("tiles");
      await ok("DELETE", "/orgs/acme/memberships/dee");
      const left = await notFound(dee.page, "/acme");
      const missing = await notFound(dee.page, "/no-such-org");
      expect(left).toBe(missing);
    } finally {
      await dee.close();
    }
  });

  it("is not found for a name no organization can have", async () => {
    await notFound(page, "/not_a_handle");
    await notFound(page, "/a--b");
  });
});
