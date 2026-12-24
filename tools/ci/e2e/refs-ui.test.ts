import type { Page, Route } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  accessibleInEveryTheme,
  route,
  see,
  startWebStack,
  statusOf,
  visit,
  type WebStack,
} from "./web-stack.js";

let stack: WebStack;
let page: Page;
let readerToken: string;
const OWNER = "ada";
const NAME = "refs";
const REPO = `/${OWNER}/${NAME}`;

const listed = (on: Page, label: "Branches" | "Tags") =>
  on.getByRole("main").getByRole("list", { name: label });
const rowOf = (on: Page, label: "Branches" | "Tags", name: string) =>
  listed(on, label)
    .getByRole("listitem")
    .filter({ has: on.getByRole("link", { name, exact: true }) });

async function branchAt(ref: string, sha: string): Promise<void> {
  await stack.rest("POST", `/repos/${OWNER}/${NAME}/git/refs`, { ref, sha });
}

async function exists(kind: "branches" | "tags", name: string): Promise<boolean> {
  const listed = await stack.rest<Record<string, { name: string }[]>>(
    "GET",
    `/repos/${OWNER}/${NAME}/${kind}?per_page=100`,
  );
  return (listed[kind] ?? []).some((row) => row.name === name);
}

beforeAll(async () => {
  stack = await startWebStack(OWNER);
  page = stack.page;
  await stack.rest("POST", "/user/repos", { name: NAME });
  await stack.rest("PUT", `/repos/${OWNER}/${NAME}/contents/README.md`, {
    message: "add README.md",
    content: btoa("# Refs\n"),
  });
  const main = await stack.rest<{ commit: { sha: string } }>(
    "GET",
    `/repos/${OWNER}/${NAME}/branches/main`,
  );
  for (const ref of [
    "refs/heads/feature/x#1",
    "refs/heads/plain",
    "refs/heads/kept",
    "refs/tags/v1",
  ])
    await branchAt(ref, main.commit.sha);
  await stack.rest("POST", `/repos/${OWNER}/${NAME}/rulesets`, {
    name: "keep kept",
    enforcement: "active",
    conditions: { ref_name: { include: ["refs/heads/kept"] } },
    rules: [{ type: "deletion" }],
  });
  const reader = await stack.rest<{ id: string }>("POST", "/admin/users", { handle: "bo" });
  readerToken = (
    await stack.rest<{ token: string }>("POST", `/admin/users/${reader.id}/tokens`, {
      type: "pat",
      scopes: [],
      expires_in_days: 1,
    })
  ).token;
  await stack.rest("PUT", `/repos/${OWNER}/${NAME}/collaborators/bo`, { permission: "pull" });
}, 180_000);

afterAll(async () => {
  await stack?.stop();
});

describe("deleting branches and tags", () => {
  it("offers no delete for the default branch", async () => {
    await visit(page, `${stack.origin}${REPO}/branches`);
    await see(rowOf(page, "Branches", "main")).toHaveCount(1);
    await see(rowOf(page, "Branches", "main").locator("summary")).toHaveCount(0);
    await see(rowOf(page, "Branches", "plain").locator("summary")).toHaveText(
      "Delete branch plain",
    );
    await accessibleInEveryTheme(page, "the branches page with delete forms");
  });

  it("deletes a branch without JavaScript, after it is confirmed", async () => {
    await stack.withoutScript(async (plain) => {
      await plain.goto(`${stack.origin}${REPO}/branches`);
      const row = rowOf(plain, "Branches", "feature/x#1");
      await row.locator("summary").click();
      await row.getByRole("button", { name: "Delete branch feature/x#1" }).click();
      await see(statusOf(plain.getByRole("main"))).toHaveText("Branch feature/x#1 deleted.");
      await see(rowOf(plain, "Branches", "feature/x#1")).toHaveCount(0);
    });
    expect(await exists("branches", "feature/x#1")).toBe(false);
  });

  it("deletes a branch once: the same form sent again after it is pushed back leaves it", async () => {
    const main = await stack.rest<{ commit: { sha: string } }>(
      "GET",
      `/repos/${OWNER}/${NAME}/branches/main`,
    );
    await branchAt("refs/heads/again", main.commit.sha);
    const answers: number[] = [];
    await stack.withoutScript(async (plain) => {
      await route(plain, `${stack.origin}${REPO}/branches`, async (held: Route) => {
        if (held.request().method() !== "POST") return held.continue();
        answers.push((await held.fetch({ maxRedirects: 0 })).status());
        await branchAt("refs/heads/again", main.commit.sha);
        const again = await held.fetch({ maxRedirects: 0 });
        answers.push(again.status());
        await held.fulfill({ response: again });
      });
      await plain.goto(`${stack.origin}${REPO}/branches`);
      const row = rowOf(plain, "Branches", "again");
      await row.locator("summary").click();
      const answered = plain.waitForEvent("framenavigated", (frame) => frame === plain.mainFrame());
      await row.getByRole("button", { name: "Delete branch again" }).click();
      await answered;
      await see(rowOf(plain, "Branches", "again")).toBeVisible();
      await see(statusOf(plain.getByRole("main"))).toHaveCount(0);
    });
    expect(answers).toEqual([200, 200]);
    expect(await exists("branches", "again")).toBe(true);
  });

  it("claims no deletion for a link naming a branch, listed or not", async () => {
    for (const name of ["main", "never-there"]) {
      await visit(page, `${stack.origin}${REPO}/branches?deleted=${name}`);
      await see(rowOf(page, "Branches", "plain")).toBeVisible();
      await see(statusOf(page.getByRole("main"))).toHaveCount(0);
    }
  });

  it("deletes a tag with JavaScript", async () => {
    await visit(page, `${stack.origin}${REPO}/tags`);
    const row = rowOf(page, "Tags", "v1");
    await row.locator("summary").click();
    await row.getByRole("button", { name: "Delete tag v1" }).click();
    const deleted = statusOf(page.getByRole("main"));
    await see(deleted).toHaveText("Tag v1 deleted.");
    await see(deleted.locator("..")).toBeFocused();
    await see(rowOf(page, "Tags", "v1")).toHaveCount(0);
    expect(await exists("tags", "v1")).toBe(false);
  });

  it("says why a rule refused a deletion, and keeps the branch", async () => {
    await visit(page, `${stack.origin}${REPO}/branches`);
    const row = rowOf(page, "Branches", "kept");
    await row.locator("summary").click();
    await row.getByRole("button", { name: "Delete branch kept" }).click();
    await see(page.getByRole("alert")).toContainText("Branch kept was not deleted:");
    await see(rowOf(page, "Branches", "kept")).toHaveCount(1);
    expect(await exists("branches", "kept")).toBe(true);
  });

  it("offers a reader who cannot push no delete at all", async () => {
    const { page: theirs, close } = await stack.signedIn(readerToken);
    try {
      await visit(theirs, `${stack.origin}${REPO}/branches`);
      await see(rowOf(theirs, "Branches", "plain")).toHaveCount(1);
      await see(theirs.getByRole("main").locator("summary")).toHaveCount(0);
      await see(theirs.getByRole("main").locator("form")).toHaveCount(0);
    } finally {
      await close();
    }
  });
});
