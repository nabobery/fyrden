// Actions secrets and variables settings, in a real browser against both
// Workers. Every page is checked with axe for WCAG 2.x A and AA. Needs
// `pnpm --filter @fyrden/web build` first (turbo does it).
import { uniqueId } from "@fyrden/testing";
import type { APIResponse, Browser, Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accessible as axe, see, startWebStack, visit, type WebStack } from "./web-stack.js";

let stack: WebStack;
let page: Page;
let browser: Browser;
const handle = "ada";
const name = "secrets";
const CANARY = `canary-${uniqueId()}`;
const received: string[] = [];

const accessible = (what: string) => axe(page, what);
const secretRow = (name: string) =>
  page
    .getByRole("list", { name: "Secrets", exact: true })
    .getByRole("listitem")
    .filter({ hasText: name });
const settings = () => `${stack.origin}/${handle}/${name}/settings`;

async function rest<T>(
  method: string,
  path: string,
  body?: unknown,
  token = stack.token,
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${stack.origin}/api${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined && {
        "Content-Type": "application/json",
        "Idempotency-Key": crypto.randomUUID(),
      }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
}

async function ok<T>(method: string, path: string, body?: unknown, token?: string): Promise<T> {
  const res = await rest<T>(method, path, body, token);
  expect(res.status, `${method} ${path}: ${JSON.stringify(res.body)}`).toBeLessThan(300);
  return res.body;
}

const asText = async (response: APIResponse): Promise<string> => {
  const headers = response
    .headersArray()
    .map(({ name, value }) => `${name}: ${value}`)
    .join("\n");
  return `${response.status()} ${response.url()}\n${headers}\n${await response.text()}`;
};

/**
 * Passes every request of `target`'s context through here, so each response
 * is read in full before the browser gets it. The browser follows a redirect
 * without asking the route again, so the page a redirect names is read here
 * too, with the same cookies (a GET, as the browser's own).
 */
async function record(target: Page): Promise<void> {
  const context = target.context();
  await context.route("**/*", async (route) => {
    const response = await route.fetch({ maxRedirects: 0 });
    received.push(await asText(response));
    const location = response.headers().location;
    if (response.status() >= 300 && response.status() < 400 && location) {
      const next = new URL(location, response.url()).href;
      received.push(await asText(await context.request.get(next, { maxRedirects: 0 })));
    }
    await route.fulfill({ response });
  });
}

/** Puts `value` into a large field at once (typing 48 KiB through `fill` stalls the page). */
async function setValue(target: Page, label: string, value: string): Promise<void> {
  await target.getByLabel(label).evaluate((field, text) => {
    (field as unknown as { value: string }).value = text;
  }, value);
}

async function close(target: Page): Promise<void> {
  await target.context().unrouteAll({ behavior: "ignoreErrors" });
  await target.context().close();
}

async function withoutScript(): Promise<Page> {
  const context = await browser.newContext({
    javaScriptEnabled: false,
    storageState: await page.context().storageState(),
  });
  const plain = await context.newPage();
  await record(plain);
  return plain;
}

async function signedIn(token: string): Promise<Page> {
  const { page: theirs } = await stack.signedIn(token);
  await record(theirs);
  return theirs;
}

async function userToken(login: string): Promise<string> {
  const user = await ok<{ id: string }>("POST", "/admin/users", { handle: login });
  const { token } = await ok<{ token: string }>("POST", `/admin/users/${user.id}/tokens`, {
    type: "pat",
    scopes: [],
    expires_in_days: 1,
  });
  return token;
}

beforeAll(async () => {
  stack = await startWebStack(handle);
  page = stack.page;
  const own = page.context().browser();
  if (!own) throw new Error("no browser");
  browser = own;
  await record(page);
  await ok("POST", "/user/repos", { name });
}, 180_000);

afterAll(async () => {
  await page?.context().unrouteAll({ behavior: "ignoreErrors" });
  const lines = stack?.workerLines() ?? [];
  await stack?.stop();
  // Read after the Workers stopped, so late output counts too.
  const leaked = [...lines, ...(stack?.workerLines() ?? [])].filter((l) => l.includes(CANARY));
  expect(leaked).toEqual([]);
});

describe("repository secrets", () => {
  it("creates a secret from the settings nav, and lists it without its value", async () => {
    await visit(page, `${settings()}`);
    const nav = page.getByRole("navigation", { name: "Repository settings" });
    await see(nav.getByRole("link", { name: "General" })).toHaveAttribute("aria-current", "page");
    await nav.getByRole("link", { name: "Secrets" }).click();
    await see(page.getByRole("heading", { name: "Actions secrets" })).toBeVisible();
    await see(page.getByText("No secrets.")).toBeVisible();
    await accessible("repository secrets, empty");
    await page.getByRole("link", { name: "New secret" }).click();
    await see(page.getByRole("heading", { name: "New secret" })).toBeVisible();
    await accessible("new repository secret");
    await page.getByLabel("Name").fill("deploy_key");
    await page.getByLabel("Value").fill(`-----BEGIN KEY-----\n${CANARY}\n-----END KEY-----\n`);
    await page.getByRole("button", { name: "Save secret" }).click();
    await see(page.getByRole("status")).toHaveText("Created the secret DEPLOY_KEY.");
    await see(page.getByRole("link", { name: "DEPLOY_KEY" })).toBeVisible();
    await accessible("repository secrets");
    const listed = await ok<{ secrets: { name: string }[] }>(
      "GET",
      `/repos/${handle}/${name}/actions/secrets`,
    );
    expect(listed.secrets.map((s) => s.name)).toEqual(["DEPLOY_KEY"]);
  });

  it("shows a refused name on its field, keeping the value out of the page", async () => {
    await visit(page, `${settings()}/secrets/actions/new`);
    await page.getByLabel("Name").fill("GITHUB_TOKEN");
    await page.getByLabel("Value").fill(CANARY);
    await page.getByRole("button", { name: "Save secret" }).click();
    await see(page.getByRole("alert")).toContainText("not starting with a digit or GITHUB_");
    await see(page.getByLabel("Name")).toHaveAttribute("aria-invalid", "true");
    // Refused, both fields stay in the browser's own boxes for a retry (the value never came back).
    await see(page.getByLabel("Name")).toHaveValue("GITHUB_TOKEN");
    await see(page.getByLabel("Value")).toHaveValue(CANARY);
    await accessible("new repository secret, refused name");
  });

  it("takes a 48 KiB value with line breaks, and refuses one byte more on the page", async () => {
    // 49,152 bytes as "\n", 65,536 as CRLF
    // (browser normalization unverified).
    const value = "ab\n".repeat(16_384);
    await visit(page, `${settings()}/secrets/actions/new`);
    await page.getByLabel("Name").fill("BIG");
    await setValue(page, "Value", value);
    await page.getByRole("button", { name: "Save secret" }).click();
    await see(page.getByRole("status")).toHaveText("Created the secret BIG.");

    await visit(page, `${settings()}/secrets/actions/new`);
    await page.getByLabel("Name").fill("BIGGER");
    await setValue(page, "Value", `${value}x`);
    await page.getByRole("button", { name: "Save secret" }).click();
    await see(page.getByRole("alert")).toContainText("At most 48 KiB");
    const listed = await ok<{ secrets: { name: string }[] }>(
      "GET",
      `/repos/${handle}/${name}/actions/secrets`,
    );
    expect(listed.secrets.map((s) => s.name).sort()).toEqual(["BIG", "DEPLOY_KEY"]);
  });

  it("updates a secret, then deletes it once its name is typed", async () => {
    await visit(page, `${settings()}/secrets/actions`);
    await page.getByRole("link", { name: "DEPLOY_KEY" }).click();
    await see(page.getByRole("heading", { name: "Secret DEPLOY_KEY" })).toBeVisible();
    await accessible("repository secret");
    await page.getByLabel("Value").fill(`${CANARY}-2`);
    await page.getByRole("button", { name: "Save secret" }).click();
    await see(page.getByRole("status")).toHaveText("Updated the secret DEPLOY_KEY.");

    await visit(page, `${settings()}/secrets/actions/DEPLOY_KEY/edit`);
    await page.getByRole("button", { name: "Delete secret" }).click();
    await see(page.getByRole("alert")).toContainText("Type DEPLOY_KEY to delete it.");
    await accessible("repository secret, delete refused");
    await page.getByLabel("Type DEPLOY_KEY to confirm").fill("DEPLOY_KEY");
    await page.getByRole("button", { name: "Delete secret" }).click();
    await see(page.getByRole("status")).toHaveText("Deleted the secret DEPLOY_KEY.");
    const listed = await ok<{ secrets: { name: string }[] }>(
      "GET",
      `/repos/${handle}/${name}/actions/secrets`,
    );
    expect(listed.secrets.map((s) => s.name)).toEqual(["BIG"]);
  });
});

describe("repository variables", () => {
  it("stores typed line breaks as \\n, updates and deletes a variable", async () => {
    await visit(page, `${settings()}/variables/actions`);
    await accessible("repository variables, empty");
    await page.getByRole("link", { name: "New variable" }).click();
    await page.getByLabel("Name").fill("region");
    await page.getByLabel("Value").fill("eu\nwest\n");
    await page.getByRole("button", { name: "Save variable" }).click();
    await see(page.getByRole("status")).toHaveText("Created the variable REGION.");
    const made = await ok<{ value: string }>(
      "GET",
      `/repos/${handle}/${name}/actions/variables/REGION`,
    );
    expect(made.value).toBe("eu\nwest\n");
    await accessible("repository variables");

    await page.getByRole("link", { name: "REGION" }).click();
    await see(page.getByLabel("Value")).toHaveValue("eu\nwest\n");
    await accessible("repository variable");
    await page.getByLabel("Value").fill("us");
    await page.getByRole("button", { name: "Save variable" }).click();
    await see(page.getByRole("status")).toHaveText("Updated the variable REGION.");

    await visit(page, `${settings()}/variables/actions/REGION/edit`);
    await page.getByLabel("Type REGION to confirm").fill("region");
    await page.getByRole("button", { name: "Delete variable" }).click();
    await see(page.getByRole("status")).toHaveText("Deleted the variable REGION.");
  });

  it("lists a full page of worst-case values, escaped", async () => {
    // 49,152 control characters: 294,912 bytes of JSON each, the most a page has to read.
    const worst = "\u0001".repeat(49_152);
    for (let i = 0; i < 7; i++)
      await ok("POST", `/repos/${handle}/${name}/actions/variables`, {
        name: `WORST_${i}`,
        value: worst,
      });
    await visit(page, `${settings()}/variables/actions`);
    await see(page.getByRole("link", { name: "WORST_0" })).toBeVisible();
    await see(page.getByText("7 variables")).toBeVisible();
    await page.getByRole("link", { name: "Next page" }).click();
    await see(page.getByRole("link", { name: "WORST_6" })).toBeVisible();
    for (let i = 0; i < 7; i++)
      await ok("DELETE", `/repos/${handle}/${name}/actions/variables/WORST_${i}`);
  });
});

describe("without JavaScript", () => {
  it("creates a secret and a variable, line breaks stored as \\n", async () => {
    const plain = await withoutScript();
    try {
      await plain.goto(`${settings()}/secrets/actions/new`);
      await plain.getByLabel("Name").fill("PLAIN");
      await plain.getByLabel("Value").fill(`${CANARY}\nplain`);
      await plain.getByRole("button", { name: "Save secret" }).click();
      await see(plain.getByRole("status")).toHaveText("Created the secret PLAIN.");

      await plain.goto(`${settings()}/variables/actions/new`);
      await plain.getByLabel("Name").fill("PLAIN");
      await plain.getByLabel("Value").fill("a\nb");
      await plain.getByRole("button", { name: "Save variable" }).click();
      await see(plain.getByRole("status")).toHaveText("Created the variable PLAIN.");
      const made = await ok<{ value: string }>(
        "GET",
        `/repos/${handle}/${name}/actions/variables/PLAIN`,
      );
      expect(made.value).toBe("a\nb");
    } finally {
      await close(plain);
    }
  });
});

describe("who may manage them", () => {
  it("gives a writer no settings entry, no list and no form", async () => {
    const token = await userToken("bo");
    await ok("PUT", `/repos/${handle}/${name}/collaborators/bo`, { permission: "push" });
    const theirs = await signedIn(token);
    try {
      await visit(theirs, `${settings()}`);
      const nav = theirs.getByRole("navigation", { name: "Repository settings" });
      await see(nav.getByRole("link", { name: "General" })).toBeVisible();
      await see(nav.getByRole("link", { name: "Secrets" })).toHaveCount(0);
      for (const path of ["secrets/actions", "secrets/actions/new", "variables/actions/new"]) {
        const response = await theirs.goto(`${settings()}/${path}`);
        expect(response?.status(), path).toBe(404);
        await see(theirs.getByLabel("Value")).toHaveCount(0);
      }
    } finally {
      await close(theirs);
    }
  });
});

describe("organization secrets and variables", () => {
  const org = "acme";
  const orgSettings = () => `${stack.origin}/settings/orgs/${org}`;

  it("reaches the organization's pages from its repository, and sets a secret for all", async () => {
    await ok("POST", "/admin/organizations", { login: org, admin: handle });
    await ok("POST", `/orgs/${org}/repos`, { name: "web" });
    await ok("POST", `/orgs/${org}/repos`, { name: "app" });
    await visit(page, `${stack.origin}/${org}/web/settings/secrets/actions`);
    await see(page.getByRole("heading", { name: "Organization secrets" })).toBeVisible();
    await page.getByRole("link", { name: "Manage organization secrets" }).click();
    await see(page).toHaveURL(`${orgSettings()}/secrets/actions`);
    await see(page.getByRole("navigation", { name: "Organization settings" })).toBeVisible();
    await accessible("organization secrets, empty");
    await page.getByRole("link", { name: "New secret" }).click();
    await see(page.getByLabel("Private repositories")).toBeChecked();
    await accessible("new organization secret");
    await page.getByLabel("Name").fill("org_token");
    await page.getByLabel("Value").fill(`${CANARY}-org`);
    await page.getByLabel("All repositories").check();
    await page.getByRole("button", { name: "Save secret" }).click();
    await see(page.getByRole("status")).toHaveText("Created the secret ORG_TOKEN.");
    await see(secretRow("ORG_TOKEN")).toContainText("Repository access: all");
    await accessible("organization secrets");

    await visit(page, `${stack.origin}/${org}/web/settings/secrets/actions`);
    await see(page.getByText("ORG_TOKEN")).toBeVisible();
  });

  it("changes a secret's access only with its value entered again", async () => {
    await visit(page, `${orgSettings()}/secrets/actions/ORG_TOKEN/edit`);
    await see(page.getByLabel("All repositories")).toBeChecked();
    await see(page.getByText("enter its value again")).toBeVisible();
    await page.getByLabel("Private repositories").check();
    await page.getByRole("button", { name: "Save secret" }).click();
    await see(page.getByLabel("Value")).toHaveAttribute("required", "");
    await see(page).toHaveURL(`${orgSettings()}/secrets/actions/ORG_TOKEN/edit`);
    await page.getByLabel("Value").fill(`${CANARY}-org-2`);
    await page.getByLabel("Private repositories").check();
    await page.getByRole("button", { name: "Save secret" }).click();
    await see(page.getByRole("status")).toHaveText("Updated the secret ORG_TOKEN.");
    await see(secretRow("ORG_TOKEN")).toContainText("Repository access: private");
  });

  it("adds and removes the repositories of a secret for selected ones", async () => {
    await visit(page, `${orgSettings()}/secrets/actions/new`);
    await page.getByLabel("Name").fill("DEPLOY");
    await page.getByLabel("Value").fill(`${CANARY}-selected`);
    await page.getByLabel("Selected repositories").check();
    await page.getByRole("button", { name: "Save secret" }).click();
    await see(page).toHaveURL(`${orgSettings()}/secrets/actions/DEPLOY/edit?created=DEPLOY`);
    await see(page.getByText("No repository can use it until you add one.")).toBeVisible();
    // The value typed on the new page is not carried into the next one.
    await see(page.getByLabel("Value")).toHaveValue("");
    await accessible("organization secret, selected, none");

    await page.getByLabel("Add repository").fill("nope");
    await page.getByRole("button", { name: "Add repository" }).click();
    await see(page.getByRole("alert")).toContainText("Not a repository of this organization.");
    await see(page.getByLabel("Add repository")).toHaveAttribute("aria-invalid", "true");
    await accessible("organization secret, repository refused");

    for (const repo of ["web", "app"]) {
      await page.getByLabel("Add repository").fill(repo);
      await page.getByRole("button", { name: "Add repository" }).click();
      await see(page.getByRole("status")).toHaveText(`Added ${repo}.`);
    }
    await see(page.getByText("2 repositories can use this secret.")).toBeVisible();
    await accessible("organization secret, selected");
    await page.getByRole("button", { name: `Remove ${org}/app` }).click();
    await see(page.getByRole("status")).toHaveText("Removed app.");
    const listed = await ok<{ repositories: { name: string }[] }>(
      "GET",
      `/orgs/${org}/actions/secrets/DEPLOY/repositories`,
    );
    expect(listed.repositories.map((r) => r.name)).toEqual(["web"]);
  });

  it("sets a variable for private repositories, then for selected ones", async () => {
    await visit(page, `${orgSettings()}/variables/actions/new`);
    await page.getByLabel("Name").fill("STAGE");
    await page.getByLabel("Value").fill("prod\nblue");
    await page.getByRole("button", { name: "Save variable" }).click();
    await see(page.getByRole("status")).toHaveText("Created the variable STAGE.");
    const made = await ok<{ value: string; visibility: string }>(
      "GET",
      `/orgs/${org}/actions/variables/STAGE`,
    );
    expect(made).toMatchObject({ value: "prod\nblue", visibility: "private" });
    await accessible("organization variables");

    await page.getByRole("link", { name: "STAGE" }).click();
    await page.getByLabel("Selected repositories").check();
    await page.getByRole("button", { name: "Save variable" }).click();
    await see(page.getByRole("status")).toHaveText("Updated the variable STAGE.");
    await visit(page, `${orgSettings()}/variables/actions/STAGE/edit`);
    await page.getByLabel("Add repository").fill("web");
    await page.getByRole("button", { name: "Add repository" }).click();
    await see(page.getByRole("status")).toHaveText("Added web.");
    await accessible("organization variable, selected");
    await visit(page, `${stack.origin}/${org}/web/settings/variables/actions`);
    await see(page.getByRole("heading", { name: "Organization variables" })).toBeVisible();
    await see(page.getByText("STAGE")).toBeVisible();
    await accessible("repository variables with the organization's");
  });

  it("sets the organization's retention, which caps its repositories' and refuses one past it", async () => {
    await visit(page, `${stack.origin}/${org}/web/settings/actions`);
    await see(page.getByLabel("Days")).toHaveAttribute("max", "90");
    // Lowered after the page was read: the field allows more than the API now does.
    await ok("PUT", `/orgs/${org}/actions/permissions/artifact-and-log-retention`, { days: 20 });
    await page.getByLabel("Days").fill("30");
    await page.getByRole("button", { name: "Save retention" }).click();
    await see(page.getByRole("alert")).toContainText("from 7 to 20");
    await see(page.getByLabel("Days")).toHaveValue("30");
    await see(page.getByLabel("Days")).toHaveAttribute("aria-invalid", "true");
    await accessible("repository Actions settings, refused");

    await visit(page, `${orgSettings()}/actions`);
    await see(page.getByRole("heading", { name: "Artifact and log retention" })).toBeVisible();
    await page.getByLabel("Days").fill("30");
    await page.getByRole("button", { name: "Save retention" }).click();
    await see(page.getByRole("status")).toHaveText("Saved: new runs are kept 30 days.");
    await accessible("organization Actions settings");
    await visit(page, `${stack.origin}/${org}/web/settings/actions`);
    await see(page.getByLabel("Days")).toHaveValue("30");
    await see(page.getByLabel("Days")).toHaveAttribute("max", "30");
    await see(page.getByText("This is the organization's value.")).toBeVisible();
  });

  it("gives a member no organization pages, and a repository's admin only its own", async () => {
    const token = await userToken("cy");
    await ok("PUT", `/orgs/${org}/memberships/cy`, { role: "member" });
    await ok("PUT", `/repos/${org}/web/collaborators/cy`, { permission: "admin" });
    const theirs = await signedIn(token);
    try {
      for (const path of ["secrets/actions", "secrets/actions/new", "variables/actions"]) {
        const response = await theirs.goto(`${orgSettings()}/${path}`);
        expect(response?.status(), path).toBe(403);
        await see(theirs.getByLabel("Value")).toHaveCount(0);
      }
      await visit(theirs, `${stack.origin}/${org}/web/settings/secrets/actions`);
      await see(theirs.getByRole("heading", { name: "Actions secrets" })).toBeVisible();
      await see(theirs.getByRole("heading", { name: "Organization secrets" })).toBeVisible();
      await see(theirs.getByRole("link", { name: "Manage organization secrets" })).toHaveCount(0);
      const notAnOrg = await theirs.goto(`${stack.origin}/settings/orgs/${handle}/secrets/actions`);
      expect(notAnOrg?.status()).toBe(404);
    } finally {
      await close(theirs);
    }
  });
});

describe("run retention", () => {
  it("sets the repository's from its Actions settings, with and without JavaScript, and clears it", async () => {
    await visit(page, `${settings()}`);
    const nav = page.getByRole("navigation", { name: "Repository settings" });
    await nav.getByRole("link", { name: "Actions" }).click();
    await see(page.getByRole("heading", { name: "Artifact and log retention" })).toBeVisible();
    await see(page.getByLabel("Days")).toHaveValue("90");
    await accessible("repository Actions settings");
    await page.getByLabel("Days").fill("14");
    await page.getByRole("button", { name: "Save retention" }).click();
    await see(page.getByRole("status")).toHaveText("Saved: new runs are kept 14 days.");
    const saved = await ok<{ days: number; inherited: boolean }>(
      "GET",
      `/repos/${handle}/${name}/actions/permissions/artifact-and-log-retention`,
    );
    expect(saved).toMatchObject({ days: 14, inherited: false });

    const plain = await withoutScript();
    try {
      await plain.goto(`${settings()}/actions`);
      await plain.getByLabel("Days").fill("21");
      await plain.getByRole("button", { name: "Save retention" }).click();
      await see(plain.getByRole("status")).toHaveText("Saved: new runs are kept 21 days.");
    } finally {
      await close(plain);
    }

    await visit(page, `${settings()}/actions`);
    await page.getByLabel("Days").fill("30");
    await page.getByRole("button", { name: "Save retention" }).click();
    await see(page.getByRole("status")).toHaveText("Saved: new runs are kept 30 days.");
    // The same page, not reloaded, with the field edited again before clearing.
    await page.getByLabel("Days").fill("33");
    await page.getByRole("button", { name: "Use the deployment's value" }).click();
    await see(page.getByRole("status")).toHaveText(
      "Cleared: new runs take the inherited retention.",
    );
    await see(page.getByLabel("Days")).toHaveValue("90");
    await accessible("repository Actions settings, inherited");
  });
});

describe("the repository's settings pages", () => {
  it("fit 320 and 1280 px, with their navigation and main controls", async () => {
    const before = page.viewportSize();
    const pages = [
      ["/settings", "button", "Save"],
      ["/settings", "button", "Delete repository"],
      ["/settings/actions", "button", "Save retention"],
      ["/settings/secrets/actions", "link", "New secret"],
      ["/settings/secrets/actions/new", "button", "Save secret"],
      ["/settings/variables/actions", "link", "New variable"],
      ["/settings/variables/actions/new", "button", "Save variable"],
      ["/settings/environments", "button", "Create environment"],
      ["/watching", "button", "Save"],
    ] as const;
    try {
      for (const width of [320, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        for (const [path, role, control] of pages) {
          await visit(page, `${stack.origin}/${handle}/${name}${path}`);
          const main = page.getByRole("main");
          await see(main.getByRole(role, { name: control, exact: true })).toBeVisible();
          if (path !== "/watching")
            await see(
              main
                .getByRole("navigation", { name: "Repository settings" })
                .getByRole("link", { name: "Environments" }),
            ).toBeInViewport();
          const widest = await page.locator("html").evaluate((html) => html.scrollWidth);
          expect(widest, `${path} at ${width}px`).toBeLessThanOrEqual(width);
        }
      }
    } finally {
      if (before) await page.setViewportSize(before);
    }
  });
});

describe("a long name on a deletion form", () => {
  const longRepo = "w".repeat(100);
  const longName = "W".repeat(255);

  it("wraps inside its section at 320, 767, 768 and 1280 px", async () => {
    await ok("POST", "/user/repos", { name: longRepo });
    await ok("POST", `/repos/${handle}/${longRepo}/actions/variables`, {
      name: longName,
      value: "v",
    });
    await ok("PUT", `/repos/${handle}/${longRepo}/environments/${longName}`, {});
    const before = page.viewportSize();
    try {
      for (const width of [320, 767, 768, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        for (const path of [
          "/settings",
          `/settings/variables/actions/${longName}/edit`,
          `/settings/environments/${longName}`,
        ]) {
          await visit(page, `${stack.origin}/${handle}/${longRepo}${path}`);
          const label = page.getByRole("main").locator('label[for="confirm"]');
          await see(label).toBeVisible();
          const spill = await label.evaluate((element) => {
            const section = element.closest("section")?.getBoundingClientRect();
            const text = element.ownerDocument.createRange();
            text.selectNodeContents(element);
            const words = text.getBoundingClientRect();
            return {
              inLabel: element.scrollWidth - element.clientWidth,
              pastSection: section ? words.right - section.right : Number.POSITIVE_INFINITY,
            };
          });
          expect(spill.inLabel, `${path}'s confirmation at ${width}px`).toBeLessThanOrEqual(0);
          expect(spill.pastSection, `${path}'s confirmation at ${width}px`).toBeLessThanOrEqual(0);
          const widest = await page.locator("html").evaluate((html) => html.scrollWidth);
          expect(widest, `${path} at ${width}px`).toBeLessThanOrEqual(width);
        }
      }
    } finally {
      if (before) await page.setViewportSize(before);
    }
  });

  it("says a mistyped one beside its field, in view, after scrolling down to it", async () => {
    const before = page.viewportSize();
    try {
      await page.setViewportSize({ width: 390, height: 600 });
      await visit(page, `${stack.origin}/${handle}/${longRepo}/settings`);
      const confirm = page.getByRole("main").getByRole("textbox", { name: /^Type w+ to confirm$/ });
      await confirm.fill("not-the-name");
      await page.getByRole("button", { name: "Delete repository" }).click();
      const refusal = page.getByRole("main").getByRole("alert");
      await see(refusal).toHaveText("Type the repository's name to delete it.");
      await see(refusal).toBeInViewport();
      await see(confirm).toHaveAttribute("aria-invalid", "true");
      await see(confirm).toHaveAccessibleDescription("Type the repository's name to delete it.");
      await accessible("repository settings, deletion refused");
      await ok("GET", `/repos/${handle}/${longRepo}`);
    } finally {
      if (before) await page.setViewportSize(before);
    }
  });
});

describe("the secret's value", () => {
  it("never came back to the browser", async () => {
    const texts = received;
    // The secret pages' own answers were read: the actions' (a data request's redirect is a
    // 202, a plain form's a 302) and the lists after them, the page without JavaScript's too.
    const read = (pattern: RegExp) => texts.some((t) => pattern.test(t.split("\n")[0] ?? ""));
    expect(read(/^202 .*\/settings\/secrets\/actions\/new\.data$/)).toBe(true);
    expect(read(/^302 .*\/settings\/secrets\/actions\/new$/)).toBe(true);
    expect(read(/^200 .*\/settings\/secrets\/actions\.data\?created=DEPLOY_KEY$/)).toBe(true);
    expect(read(/^200 .*\/settings\/secrets\/actions\?created=PLAIN$/)).toBe(true);
    expect(texts.filter((t) => t.includes(CANARY))).toEqual([]);
  });
});
