// Needs `pnpm --filter @fyrden/web build` first (turbo does it).
import { createDpopKey, exchangeToken } from "@fyrden/sdk";
import type { Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mcpClient } from "./forge.js";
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
let adaId = "";
let readerToken = "";
let readerGrant = "";
const handle = "ada";
const name = "agents-demo";
const accessible = (what: string) => axe(page, what);
const agentsPage = () => `${stack.origin}/${handle}/${name}/agents`;

beforeAll(async () => {
  stack = await startWebStack(handle);
  page = stack.page;
  adaId = (await stack.rest<{ id: string }>("GET", "/user")).id;
  await stack.rest("POST", "/user/repos", { name });
  await stack.rest("POST", `/repos/${handle}/${name}/issues`, { title: "Opened by ada" });

  await stack.rest("POST", "/agents", { handle: "atlas-bot" });
  const own = await stack.rest<{ token: string }>("POST", "/agents/atlas-bot/tokens", {});
  const grant = await stack.rest<{ id: string }>("POST", "/grants", {
    agent: "atlas-bot",
    scopes: ["metadata:read", "issues:write"],
    repositories: [`${handle}/${name}`],
  });
  const key = await createDpopKey();
  const delegated = await exchangeToken(
    stack.origin,
    { subjectToken: own.token, grantId: grant.id, resource: `${stack.origin}/mcp` },
    { dpop: key, signal: AbortSignal.timeout(30_000) },
  );
  await mcpClient(stack.origin, delegated.access_token, key).tool("create_issue", {
    owner: handle,
    repo: name,
    title: "Opened by atlas-bot",
  });

  const reader = await stack.rest<{ id: string }>("POST", "/admin/users", { handle: "bo" });
  readerToken = (
    await stack.rest<{ token: string }>("POST", `/admin/users/${reader.id}/tokens`, {
      type: "pat",
      scopes: [],
      expires_in_days: 1,
    })
  ).token;
  await stack.rest("PUT", `/repos/${handle}/${name}/collaborators/bo`, { permission: "pull" });
  await stack.rest("POST", "/agents", { handle: "bo-bot" }, readerToken);
  readerGrant = (
    await stack.rest<{ id: string }>(
      "POST",
      "/grants",
      { agent: "bo-bot", scopes: ["metadata:read"], repositories: [`${handle}/${name}`] },
      readerToken,
    )
  ).id;
}, 180_000);

afterAll(async () => {
  await stack?.stop();
});

describe("a repository's Agents tab", () => {
  it("is a tab of every repository page, current on its own", async () => {
    await visit(page, `${stack.origin}/${handle}/${name}`);
    const tabs = page.getByRole("navigation", { name: "Repository" });
    await see(tabs.getByRole("link")).toHaveCount(9);
    await tabs.getByRole("link", { name: "Agents" }).click();
    await see(page).toHaveURL(agentsPage());
    await see(tabs.getByRole("link", { name: "Agents" })).toHaveAttribute("aria-current", "page");
  });

  it("lists the owner's grant for it with its repository by name, and revokes nobody else's", async () => {
    await visit(page, agentsPage());
    const grants = page.getByRole("list", { name: "Your grants for this repository" });
    await see(grants.getByRole("listitem")).toHaveCount(1);
    await see(grants.locator(".grant-chain")).toHaveText(/ada.*atlas-bot/);
    await grants.getByText("1 repository", { exact: true }).click();
    await see(grants.getByRole("link", { name: `${handle}/${name}` })).toBeVisible();
    await see(grants.getByRole("button", { name: "Revoke atlas-bot's grant" })).toBeVisible();
    await see(page.getByText("bo-bot")).toHaveCount(0);
    await accessible("repository agents, as its owner");

    const forged = await page.request.post(agentsPage(), {
      headers: { Origin: stack.origin },
      form: { intent: "revoke-grant", viewer: adaId, grant: readerGrant },
    });
    expect(await forged.text()).not.toContain("Grant revoked.");
    const theirs = await stack.rest<{ grants: { id: string; revoked_at: number | null }[] }>(
      "GET",
      "/grants",
      undefined,
      readerToken,
    );
    expect(theirs.grants.find((g) => g.id === readerGrant)?.revoked_at).toBeNull();
  });

  it("shows the audit log newest first, an agent's work as acting for its user, filtered without a script", async () => {
    await visit(page, agentsPage());
    const log = page.getByRole("list", { name: "Audit log" });
    const opened = log.getByRole("listitem").filter({ hasText: "issue.open" });
    await see(opened).toHaveCount(2);
    await see(opened.first()).toContainText("atlas-bot");
    await see(opened.first()).toContainText("acting for");
    await see(opened.first()).toContainText(/ada\s*\(you\)/);
    await see(opened.first()).toContainText("#2");
    await see(opened.nth(1)).not.toContainText("acting for");
    await see(log).not.toContainText("usr_");
    await see(log).not.toContainText("agt_");

    await stack.withoutScript(async (plain) => {
      await plain.goto(agentsPage());
      await plain.getByLabel("Action").fill("issue.open");
      await plain.getByLabel("Done by").selectOption({ label: "ada" });
      await plain.getByRole("button", { name: "Filter" }).click();
      await see(plain).toHaveURL(/action=issue\.open&actor_id=usr_/);
      const filtered = plain.getByRole("list", { name: "Audit log" }).getByRole("listitem");
      await see(filtered).toHaveCount(2);
      await see(filtered.first()).toContainText("atlas-bot");
      await plain.getByRole("link", { name: "Clear filters" }).click();
      await see(plain).toHaveURL(agentsPage());
      await plain.locator(".connect-agent-sheet > summary").click();
      await see(plain.locator(".connect-agent-sheet-panel .connect-snippet").first()).toHaveText(
        `${stack.origin}/mcp`,
      );
    });

    await visit(page, agentsPage());
    await page.getByLabel("Action").fill("issue.open");
    await page.getByLabel("Done by").selectOption({ label: "ada" });
    const filter = page.getByRole("button", { name: "Filter" });
    await filter.focus();
    await page.keyboard.press("Enter");
    await see(page).toHaveURL(/action=issue\.open/);
    await see(filter).toBeFocused();
    await see(page.getByLabel("Action")).toHaveValue("issue.open");
    await page.getByLabel("Action").fill("issue.opened");
    await page.getByLabel("Action").press("Enter");
    await see(page).toHaveURL(/action=issue\.opened/);
    await see(page.getByLabel("Action")).toBeFocused();
    const announced = statusOf(page.getByRole("region", { name: "Recent activity" }));
    await see(announced).toHaveText(
      "No entries match these filters. Filters: action issue.opened, done by the account chosen.",
    );
    await page.getByLabel("Action").fill("label.create");
    await page.getByLabel("Action").press("Enter");
    await see(page).toHaveURL(/action=label\.create/);
    await see(announced).toHaveText(
      "No entries match these filters. Filters: action label.create, done by the account chosen.",
    );
    await page.getByRole("link", { name: "Clear filters" }).click();
    await see(page).toHaveURL(agentsPage());
    await see(page.getByLabel("Action")).toHaveValue("");
    await see(page.getByLabel("Done by")).toHaveValue("");

    await visit(page, `${agentsPage()}?action=Not%20one`);
    await see(page.getByText("An action is lower-case words joined by dots")).toBeVisible();
    await visit(page, `${agentsPage()}?cursor=${"x".repeat(40)}`);
    await see(page.getByRole("main")).not.toContainText("Application Error");
  });

  it("fits every width, the Connect agent sheet open on a template repository's home", async () => {
    const before = page.viewportSize();
    const long = "agent-with-a-very-long-handle-and-name";
    const template = "agents-template";
    await stack.rest("POST", "/user/repos", { name: template });
    await stack.rest("PATCH", `/repos/${handle}/${template}`, { is_template: true });
    await stack.rest("POST", "/agents", { handle: long });
    const wide = await stack.rest<{ id: string }>("POST", "/grants", {
      agent: long,
      scopes: ["metadata:read"],
      repositories: [`${handle}/${name}`],
    });
    try {
      for (const width of [320, 390, 480, 768, 850, 1440]) {
        await page.setViewportSize({ width, height: 800 });
        await visit(page, agentsPage());
        const widest = () => page.locator("html").evaluate((html) => html.scrollWidth);
        const shown = page.locator(".grant-chain .identity-handle", { hasText: long });
        await see(shown).toBeVisible();
        expect(
          await shown.evaluate((h) => h.scrollWidth <= h.clientWidth),
          `${long} unclipped at ${width}px`,
        ).toBe(true);
        expect(await widest(), `agents at ${width}px`).toBeLessThanOrEqual(width);
        const revoke = page.getByRole("button", { name: `Revoke ${long}'s grant` });
        await revoke.scrollIntoViewIfNeeded();
        await see(revoke).toBeInViewport({ ratio: 1 });
        await visit(page, `${stack.origin}/${handle}/${template}`);
        await see(page.locator(".repo-actions").getByText("Use template")).toBeVisible();
        await page.locator(".repo-actions .connect-agent-sheet > summary").click();
        const panel = page.locator(".repo-actions .connect-agent-sheet-panel");
        await see(panel).toBeVisible();
        await see(panel.locator(".connect-snippet").first()).toHaveText(`${stack.origin}/mcp`);
        await see(panel.getByText(`${handle}/${template}`, { exact: true }).first()).toBeVisible();
        const box = await panel.boundingBox();
        expect(box?.x ?? -1, `sheet's left edge at ${width}px`).toBeGreaterThanOrEqual(0);
        expect(
          (box?.x ?? 0) + (box?.width ?? 0),
          `sheet's right edge at ${width}px`,
        ).toBeLessThanOrEqual(width);
        expect(await widest(), `home at ${width}px, the sheet open`).toBeLessThanOrEqual(width);
      }
      await accessible("the Connect agent sheet open");
      const longName = `r${"e".repeat(98)}o`;
      await stack.rest("POST", "/user/repos", { name: longName });
      for (const width of [320, 390, 480]) {
        await page.setViewportSize({ width, height: 800 });
        await visit(page, `${stack.origin}/${handle}/${longName}/agents`);
        expect(
          await page.locator("html").evaluate((html) => html.scrollWidth),
          `a 100-character name's agents page at ${width}px`,
        ).toBeLessThanOrEqual(width);
      }
    } finally {
      await stack.rest("DELETE", `/grants/${wide.id}`);
      if (before) await page.setViewportSize(before);
    }
  });
  it("revokes the owner's own grant", async () => {
    await visit(page, agentsPage());
    await page.getByRole("button", { name: "Revoke atlas-bot's grant" }).click();
    await see(
      page.getByRole("main").getByRole("status").filter({ hasText: "Grant revoked." }),
    ).toHaveText("Grant revoked.");
    await see(page.getByText("No grant of yours reaches this repository.")).toBeVisible();
  });

  it("tells a reader the log is for administrators, and shows them their own grant", async () => {
    const { page: theirs, close } = await stack.signedIn(readerToken);
    try {
      await visit(theirs, agentsPage());
      await see(
        theirs.getByText("Only this repository's administrators can read its audit log."),
      ).toBeVisible();
      const grants = theirs.getByRole("list", { name: "Your grants for this repository" });
      await see(grants.getByRole("listitem")).toHaveCount(1);
      await see(grants).toContainText("bo-bot");
      await see(grants).not.toContainText("atlas-bot");
      await see(theirs.locator(".connect-agent-sheet > summary")).toHaveText("Connect agent");
      await see(theirs.getByRole("list", { name: "Audit log" })).toHaveCount(0);
      await axe(theirs, "repository agents, as a reader");
    } finally {
      await close();
    }
  });
});
