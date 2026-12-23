// Needs `pnpm --filter @fyrden/web build` first (turbo does it).
//
// The webhook secret flow needs FYRDEN_E2E_WEBHOOK_URL, a public https URL (as
// webhook-redelivery.test.ts takes it: adding a hook resolves its host over DNS-over-HTTPS
// and pings it), and is skipped without it. Its WEBHOOKS_KEY comes from web-stack.ts's env
// file, made for each run: neither `vars` nor this process's environment reaches the
// auxiliary API Worker (measured, wrangler 4.156.1).
import type { Page } from "@playwright/test";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  accessibleInEveryTheme,
  see,
  shownSecrets,
  startWebStack,
  statusOf,
  visit,
  type WebStack,
} from "./web-stack.js";

const RECEIVER_URL = process.env.FYRDEN_E2E_WEBHOOK_URL;
const handle = "ada";

let stack: WebStack;
let page: Page;
/** Each test's own repository, so each passes alone and in any order. */
let name = "";
let repoCount = 0;

const settings = () => `${stack.origin}/${handle}/${name}/settings`;
const repoApi = () => `/repos/${handle}/${name}`;
const nav = (on: Page) => on.getByRole("navigation", { name: "Repository settings" });

interface Ruleset {
  id: number;
  name: string;
  enforcement: string;
  actor_types: string[] | null;
  bypass_actors: { actor_id: string }[];
  rules: { type: string; parameters?: Record<string, unknown> }[];
}

async function userToken(login: string): Promise<string> {
  const user = await stack.rest<{ id: string }>("POST", "/admin/users", { handle: login });
  const { token } = await stack.rest<{ token: string }>("POST", `/admin/users/${user.id}/tokens`, {
    type: "pat",
    scopes: [],
    expires_in_days: 1,
  });
  return token;
}

/** A ruleset like the one the first test makes through the page. */
async function seedRuleset(): Promise<Ruleset> {
  return stack.rest<Ruleset>("POST", `${repoApi()}/rulesets`, {
    name: "agents-use-prs",
    enforcement: "active",
    conditions: { ref_name: { include: ["~DEFAULT_BRANCH"] } },
    actor_types: ["agent"],
    bypass_actors: [{ actor_type: "RepositoryRole", actor_id: "admin", bypass_mode: "always" }],
    rules: [
      {
        type: "pull_request",
        parameters: {
          required_approving_review_count: 1,
          dismiss_stale_reviews_on_push: false,
          require_last_push_approval: false,
          required_review_thread_resolution: false,
          require_code_owner_review: false,
          allowed_merge_methods: ["merge", "squash", "rebase"],
          allow_agent_approvals: true,
        },
      },
    ],
  });
}

async function fits(path: string, widths: readonly number[]): Promise<void> {
  const before = page.viewportSize();
  try {
    for (const width of widths) {
      await page.setViewportSize({ width, height: 900 });
      await visit(page, `${settings()}${path}`);
      await see(nav(page).getByRole("link", { name: "Webhooks" })).toBeVisible();
      const widest = await page.locator("html").evaluate((html) => html.scrollWidth);
      expect(widest, `${path} at ${width}px`).toBeLessThanOrEqual(width);
    }
  } finally {
    if (before) await page.setViewportSize(before);
  }
}

beforeAll(async () => {
  stack = await startWebStack(handle);
  page = stack.page;
}, 180_000);

beforeEach(async () => {
  name = `guarded-${++repoCount}`;
  await stack.rest("POST", "/user/repos", { name });
});

afterAll(async () => {
  const lines = stack?.workerLines() ?? [];
  await stack?.stop();
  const leaked = [...lines, ...(stack?.workerLines() ?? [])].filter((l) => l.includes("whsec_"));
  expect(leaked.length, "Worker lines holding a webhook secret").toBe(0);
});

describe("rulesets", () => {
  it("makes one from the settings nav whose three agent controls are kept apart", async () => {
    await visit(page, settings());
    await see(page.getByRole("link", { name: "Manage rulesets" })).toBeVisible();
    await nav(page).getByRole("link", { name: "Rulesets" }).click();
    await see(page.getByText("No rulesets.")).toBeVisible();
    await page.getByRole("link", { name: "New ruleset" }).click();
    await see(page.getByRole("heading", { name: "New ruleset" })).toBeVisible();
    await accessibleInEveryTheme(page, "new ruleset");

    await page.getByLabel("Name", { exact: true }).fill("agents-use-prs");
    await page.getByLabel("Only these kinds:").check();
    await page.getByLabel("Agents", { exact: true }).check();
    await page.getByLabel("Bypass list").selectOption("admin");
    await page.getByLabel("Require a pull request").check();
    await page.getByLabel("Required approvals").fill("1");
    await page.getByLabel("Count reviews by agents").check();
    await see(page.getByText("neither does an agent's request for changes")).toBeVisible();
    await page.getByRole("button", { name: "Create ruleset" }).click();
    await see(statusOf(page)).toHaveText("Created the ruleset agents-use-prs.");
    await see(page).toHaveURL(/\/settings\/rules\/\d+\?created=agents-use-prs$/);

    const { rulesets } = await stack.rest<{ rulesets: Ruleset[] }>("GET", `${repoApi()}/rulesets`);
    expect(rulesets).toHaveLength(1);
    const made = rulesets[0];
    expect(made?.actor_types).toEqual(["agent"]);
    expect(made?.bypass_actors.map((a) => a.actor_id)).toEqual(["admin"]);
    expect(made?.rules.find((r) => r.type === "pull_request")?.parameters).toMatchObject({
      required_approving_review_count: 1,
      allow_agent_approvals: true,
    });
    await accessibleInEveryTheme(page, "a ruleset");
  });

  it("changes one without JavaScript, refuses branch rules on tags, and deletes it", async () => {
    const { id } = await seedRuleset();
    await stack.withoutScript(async (plain) => {
      await plain.goto(`${settings()}/rules/${id}`);
      await plain.getByLabel(/^Evaluate/).check();
      await plain.getByRole("button", { name: "Save ruleset" }).click();
      await see(plain.getByRole("status")).toHaveText("Updated the ruleset agents-use-prs.");
      await plain.getByLabel("Tags", { exact: true }).check();
      await plain.getByLabel("Require signed commits").check();
      await plain.getByRole("button", { name: "Save ruleset" }).click();
      await see(plain.getByRole("alert")).toContainText(
        "Signed commits and status checks apply to branch rulesets only.",
      );
      await see(plain.getByLabel("Tags", { exact: true })).toBeChecked();
    });
    const saved = await stack.rest<Ruleset>("GET", `${repoApi()}/rulesets/${id}`);
    expect(saved.enforcement).toBe("evaluate");

    await visit(page, `${settings()}/rules`);
    await see(
      page
        .getByRole("list", { name: "Rulesets" })
        .getByRole("listitem")
        .filter({ hasText: "agents-use-prs" }),
    ).toContainText("Applies to agents");
    await accessibleInEveryTheme(page, "rulesets");
    await page.getByRole("link", { name: "agents-use-prs" }).click();
    await page.getByRole("button", { name: "Delete ruleset" }).click();
    await see(statusOf(page)).toHaveText("Deleted the ruleset agents-use-prs.");
    const after = await stack.rest<{ rulesets: Ruleset[] }>("GET", `${repoApi()}/rulesets`);
    expect(after.rulesets).toEqual([]);
  });
});

describe("collaborators", () => {
  it("adds one, changes their role, and removes them, with and without JavaScript", async () => {
    await userToken("cy");
    await visit(page, settings());
    await nav(page).getByRole("link", { name: "Access" }).click();
    await see(page.getByText("No one has been given direct access.")).toBeVisible();
    await accessibleInEveryTheme(page, "access, none");
    await page.getByLabel("Username", { exact: true }).fill("cy");
    await page.getByLabel("Write", { exact: true }).check();
    await page.getByRole("button", { name: "Add collaborator" }).click();
    await see(statusOf(page)).toHaveText("Gave cy the Write role.");
    await see(page.getByLabel("Role for cy")).toHaveValue("push");
    await accessibleInEveryTheme(page, "access");

    await stack.withoutScript(async (plain) => {
      await plain.goto(`${settings()}/access`);
      await plain.getByLabel("Role for cy").selectOption("triage");
      await plain.getByRole("button", { name: "Change role of cy" }).click();
      await see(plain.getByRole("status")).toHaveText("Changed cy's role to Triage.");
    });
    const listed = await stack.rest<{ collaborators: { login: string; permission: string }[] }>(
      "GET",
      `${repoApi()}/collaborators`,
    );
    expect(listed.collaborators.map((c) => [c.login, c.permission])).toEqual([["cy", "triage"]]);

    await visit(page, `${settings()}/access`);
    await page.getByRole("button", { name: "Remove cy" }).click();
    await see(statusOf(page)).toHaveText("Removed cy's direct access.");
    await see(page.getByText("No one has been given direct access.")).toBeVisible();
  });

  it("shows a writer the rulesets and collaborators to read, and no webhooks", async () => {
    const token = await userToken("bo");
    await stack.rest("PUT", `${repoApi()}/collaborators/bo`, { permission: "push" });
    await stack.rest("POST", `${repoApi()}/rulesets`, {
      name: "main",
      enforcement: "active",
      conditions: { ref_name: { include: ["~DEFAULT_BRANCH"] } },
      rules: [{ type: "deletion" }],
    });
    const { page: theirs, close } = await stack.signedIn(token);
    try {
      await visit(theirs, settings());
      await see(nav(theirs).getByRole("link", { name: "Rulesets" })).toBeVisible();
      await see(nav(theirs).getByRole("link", { name: "Access" })).toBeVisible();
      await see(nav(theirs).getByRole("link", { name: "Webhooks" })).toHaveCount(0);
      await visit(theirs, `${settings()}/access`);
      await see(
        theirs.getByRole("list", { name: "Collaborators" }).getByText("bo", { exact: true }),
      ).toBeVisible();
      await see(theirs.getByRole("button", { name: "Add collaborator" })).toHaveCount(0);
      await visit(theirs, `${settings()}/rules`);
      await see(theirs.getByRole("link", { name: "New ruleset" })).toHaveCount(0);
      await theirs.getByRole("link", { name: "main", exact: true }).click();
      await see(theirs.getByLabel("Name", { exact: true })).toBeDisabled();
      await see(theirs.getByRole("button", { name: "Save ruleset" })).toHaveCount(0);
      expect((await theirs.goto(`${settings()}/rules/new`))?.status()).toBe(404);
      await visit(theirs, `${settings()}/hooks`);
      await see(theirs.getByText("You cannot see this repository's webhooks.")).toBeVisible();
      await see(theirs.getByRole("button", { name: "Add webhook" })).toHaveCount(0);
    } finally {
      await close();
    }
  });
});

describe("webhooks", () => {
  it("starts with none, and says why a URL is refused, keeping it typed", async () => {
    await visit(page, settings());
    await nav(page).getByRole("link", { name: "Webhooks" }).click();
    await see(page.getByText("No webhooks.")).toBeVisible();
    await accessibleInEveryTheme(page, "webhooks, none");
    await page.getByLabel("Payload URL").fill("http://example.com/hook");
    await page.getByRole("button", { name: "Add webhook" }).click();
    await see(page.locator("#hook-url-error")).toContainText("must be https");
    await see(page.getByLabel("Payload URL")).toHaveValue("http://example.com/hook");
    await see(page.getByLabel("Payload URL")).toHaveAttribute("aria-invalid", "true");
    expect(await shownSecrets(page, /^whsec_/)).toEqual([]);
    await accessibleInEveryTheme(page, "webhooks, a refused URL");
  });

  it.skipIf(!RECEIVER_URL)(
    "shows a new hook's secret once, rotates it, drops the previous one, pings and deletes",
    async () => {
      await visit(page, `${settings()}/hooks`);
      await page.getByLabel("Payload URL").fill(RECEIVER_URL ?? "");
      await page.getByRole("button", { name: "Add webhook" }).click();
      const noKey = page.getByText("The server has no key to keep webhook secrets with");
      const madeHeading = page.getByRole("heading", { name: "Your new webhook's signing secret" });
      await see(madeHeading.or(noKey)).toBeVisible();
      await see(noKey, "the API has the WEBHOOKS_KEY web-stack.ts's env file sets").toHaveCount(0);
      await see(madeHeading).toBeVisible();
      const [made, ...more] = await shownSecrets(page, /^whsec_/);
      expect(more).toEqual([]);
      expect(made).toMatchObject({ shaped: true, visible: true });
      await page.getByRole("link", { name: "See the webhook and its deliveries" }).click();
      await see(page).toHaveURL(/\/settings\/hooks\/\d+$/);
      await see(page.getByRole("heading", { name: "Recent deliveries" })).toBeVisible();
      expect(await shownSecrets(page, /^whsec_/)).toEqual([]);
      await accessibleInEveryTheme(page, "a webhook");

      await page.getByRole("button", { name: "Rotate secret" }).click();
      await see(page.getByRole("heading", { name: "Your new signing secret" })).toBeVisible();
      const [rotated] = await shownSecrets(page, /^whsec_/);
      expect(rotated?.shaped).toBe(true);
      expect(rotated?.digest).not.toBe(made?.digest);
      await page.getByRole("button", { name: "Drop previous secret" }).click();
      await see(statusOf(page)).toContainText("Dropped the previous secret");
      await page.getByRole("button", { name: "Send ping" }).click();
      await see(statusOf(page)).toContainText("Sent a ping");
      await fits(
        new URL(page.url()).pathname.replace(`/${handle}/${name}/settings`, ""),
        [320, 390, 1440],
      );

      await page.getByRole("button", { name: "Delete webhook" }).click();
      await see(statusOf(page)).toHaveText("Deleted the webhook.");
      await see(page.getByText("No webhooks.")).toBeVisible();
    },
  );
});

describe("the pages' layout", () => {
  it("fits 320, 390 and 1440 px with no sideways scroll", async () => {
    const { id } = await seedRuleset();
    for (const path of ["/rules", "/rules/new", `/rules/${id}`, "/access", "/hooks"])
      await fits(path, [320, 390, 1440]);
  });
});
