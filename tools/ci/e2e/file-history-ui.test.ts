// A file's history in a real browser against both Workers: on a branch whose name holds a
// slash and on a tag, through stretches of history that change nothing for the file, to a
// file a commit deleted. Needs `pnpm --filter @fyrden/web build` first (turbo does it).

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  accessible,
  FILE_VIEW_SETTLED_MS,
  see,
  settledFileView,
  startWebStack,
  visit,
  type WebStack,
} from "./web-stack.js";

let stack: WebStack;
let page: Page;
const REPO = "/ada/history";
/** Enough commits between the file's two changes that a whole page of history (2,000 examined) has none. */
const FILLER_COMMITS = 4_500;

/** A fast-import stream: the file, filler that never touches it, a change, then a deletion. */
function history(): string {
  const parts: string[] = [];
  let mark = 0;
  const commit = (subject: string, change: string) => {
    mark += 1;
    const from = mark > 1 ? `from :${mark - 1}\n` : "";
    const message = `${subject}\n`;
    parts.push(
      `commit refs/heads/topic/next\nmark :${mark}\ncommitter Ada <ada@fyrden.invalid> ${1_790_000_000 + mark} +0000\ndata ${message.length}\n${message}${from}${change}\n`,
    );
  };
  const write = (path: string, text: string) =>
    `M 100644 inline ${path}\ndata ${text.length}\n${text}\n`;
  commit("First version of notes", `${write("notes.txt", "one\n")}${write("old.txt", "old\n")}`);
  for (let i = 0; i < FILLER_COMMITS; i++) commit(`Filler ${i}`, write("filler.txt", `${i}\n`));
  commit("Second version of notes", write("notes.txt", "two\n"));
  commit("Remove old", "D old.txt\n");
  return parts.join("");
}

beforeAll(async () => {
  stack = await startWebStack("ada");
  ({ page } = stack);
  await mkdir(join(stack.scratch, "home"), { recursive: true });
  await writeFile(join(stack.scratch, "home/.gitconfig"), "");
  const rest = async (path: string, body: unknown) => {
    const res = await fetch(`${stack.origin}/api${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${stack.token}`,
        "Content-Type": "application/json",
        "Idempotency-Key": crypto.randomUUID(),
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    expect(res.ok, `${path}: ${text}`).toBe(true);
    return JSON.parse(text) as { token: string };
  };
  await rest("/user/repos", { name: "history" });
  const { token } = await rest("/user/git-tokens", {});
  const remote = `http://x-access-token:${token}@127.0.0.1:${stack.port}/ada/history.git`;
  const work = join(stack.scratch, "work");
  await stack.git(["init", "-q", "--bare", work], stack.scratch);
  await stack.git(["fast-import", "--quiet"], work, history());
  await stack.git(["tag", "v1", "refs/heads/topic/next"], work);
  const first = (
    await stack.git(["rev-list", "--max-parents=0", "refs/heads/topic/next"], work)
  ).trim();
  await stack.git(["branch", "short", first], work);
  await stack.git(["push", "-q", remote, "refs/heads/topic/next:refs/heads/main"], work);
  await stack.git(
    ["push", "-q", remote, "refs/heads/topic/next", "refs/heads/short", "refs/tags/v1"],
    work,
  );
}, 240_000);

afterAll(async () => {
  await stack?.stop();
});

const commits = () => page.getByRole("list", { name: "Commits" });
const filesOf = (subject: string) => new RegExp(`^${subject}, files at [0-9a-f]{7}$`);
const commitLink = (subject: string) => commits().getByRole("link", { name: filesOf(subject) });

/** Follows the pager to the older commit named `subject`: how many empty stretches it crossed. */
async function pageTo(subject: string): Promise<number> {
  const row = commitLink(subject);
  const pager = page.getByRole("link", { name: /^(Continue|Older commits)$/ });
  let emptyStretches = 0;
  for (let step = 0; step < 20; step++) {
    await see(row.or(pager).first()).toBeVisible();
    if (await row.isVisible()) return emptyStretches;
    if ((await pager.textContent()) === "Continue") {
      emptyStretches += 1;
      await accessible(page, "an empty stretch of history");
    }
    const before = page.url();
    await pager.click();
    await see(page).not.toHaveURL(before);
  }
  throw new Error(`${subject} is not within 20 pages.`);
}

describe("a file's history", () => {
  it("opens from the file, staying on its revision, and pages to its first change", async () => {
    await visit(page, `${stack.origin}${REPO}/blob/topic%2Fnext/notes.txt`);
    await page.getByRole("link", { name: "History", exact: true }).click();
    const history = `${stack.origin}${REPO}/commits/topic%2Fnext/notes.txt`;
    await see(page).toHaveURL(history);
    await see(page.getByText("Renames aren't followed")).toBeVisible();
    await see(commitLink("Second version of notes")).toBeVisible();
    await see(commitLink("Filler 1")).toHaveCount(0);
    await accessible(page, "a file's history");

    const empty = await pageTo("First version of notes");
    expect(empty, "stretches with no change for this file").toBeGreaterThanOrEqual(1);
    await see(page).toHaveURL(new RegExp(`^${history}\\?cursor=`));

    await page.getByRole("link", { name: "View file" }).first().click();
    await see(page).toHaveURL(/\/blob\/[0-9a-f]{40}\/notes\.txt$/);
    await see(settledFileView(page).getByText("one")).toBeVisible({
      timeout: FILE_VIEW_SETTLED_MS,
    });
    await page.goBack();
    const row = commits().getByRole("listitem").first();
    await row.getByRole("link", { name: /files at [0-9a-f]{7}$/i }).click();
    await see(page).toHaveURL(/\/tree\/[0-9a-f]{40}/);
    await page.goBack();
    await row.getByRole("link").first().click();
    await see(page).toHaveURL(/\/commit\/[0-9a-f]{40}$/);
  }, 180_000);

  it("stays on a tag", async () => {
    await visit(page, `${stack.origin}${REPO}/commits/v1/notes.txt`);
    await see(commitLink("Second version of notes")).toBeVisible();
    await page
      .getByRole("link", { name: "Older commits" })
      .or(page.getByRole("link", { name: "Continue" }))
      .first()
      .click();
    await see(page).toHaveURL(/\/commits\/v1\/notes\.txt\?cursor=/);
  });

  it("shows a whole revision's history with no path", async () => {
    await visit(page, `${stack.origin}${REPO}/commits/topic%2Fnext`);
    await see(commitLink("Remove old")).toBeVisible();
    await see(page.getByRole("link", { name: "View file" })).toHaveCount(0);
  });

  it("says when nothing changed a path, without calling the repository empty", async () => {
    await visit(page, `${stack.origin}${REPO}/commits/short/never-there.txt`);
    await see(page.getByText("No commits changed this path at this revision.")).toBeVisible();
    await see(page.getByText("No commits yet.")).toHaveCount(0);
    await accessible(page, "a path with no history");
  });

  it("leads from a commit that deleted a file to that file's history", async () => {
    await visit(page, `${stack.origin}${REPO}/commits/main/old.txt`);
    await see(commitLink("Remove old")).toBeVisible();
    await commits()
      .getByRole("listitem")
      .filter({ has: page.getByRole("link", { name: filesOf("Remove old") }) })
      .getByRole("link", { name: "View file" })
      .click();
    await see(page.getByText(/This file doesn't exist at/)).toBeVisible();
    await accessible(page, "a deleted file");
    await page.getByRole("link", { name: "See this path's history" }).click();
    await see(page).toHaveURL(/\/commits\/[0-9a-f]{40}\/old\.txt$/);
    await see(commitLink("Remove old")).toBeVisible();
    expect(stack.refused).toEqual([]);
  });
});
