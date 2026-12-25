// Needs `pnpm --filter @fyrden/web build` first (turbo does it).
//
// A repository made public is read by another signed-in user through fyrden-web and stock git;
// made private, both are refused on the next request.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startWebStack, visit, type WebStack } from "./web-stack.js";

const OWNER = "ada";
const NAME = "shown";

let stack: WebStack;
let reader: { page: Page; token: string; close(): Promise<void> };

beforeAll(async () => {
  stack = await startWebStack(OWNER);
  await stack.rest("POST", "/user/repos", { name: NAME });
  await stack.rest("POST", `/repos/${OWNER}/${NAME}/file-commits`, {
    branch: "main",
    message: "first",
    changes: [{ path: "a.txt", content: "a\n" }],
  });
  const user = await stack.rest<{ id: string }>("POST", "/admin/users", { handle: "bea" });
  const { token } = await stack.rest<{ token: string }>("POST", `/admin/users/${user.id}/tokens`, {
    type: "pat",
    scopes: [],
    expires_in_days: 1,
  });
  reader = { ...(await stack.signedIn(token)), token };
}, 180_000);

afterAll(async () => {
  await reader?.close();
  await stack?.stop();
});

const setVisibility = (visibility: string) =>
  stack.rest("PUT", `/repos/${OWNER}/${NAME}/visibility`, { visibility });

/** True when the clone succeeds, false when git says the repository was not found. */
async function cloned(into: string): Promise<boolean> {
  const remote = `http://x-access-token:${reader.token}@127.0.0.1:${stack.port}/${OWNER}/${NAME}.git`;
  const work = join(stack.scratch, into);
  await mkdir(work, { recursive: true });
  await writeFile(join(work, ".keep"), "");
  return stack.git(["clone", "-q", remote, join(work, "repo")], work).then(
    () => true,
    (error: unknown) => {
      if (/not found/i.test(String(error))) return false;
      throw error;
    },
  );
}

describe("a repository's visibility", () => {
  it("lets another user read it on the web and with git while public, and refuses both once private", async () => {
    const file = `${stack.origin}/${OWNER}/${NAME}/blob/main/a.txt`;
    expect((await visit(reader.page, file))?.status()).toBe(404);
    expect(await cloned("before")).toBe(false);

    await setVisibility("public");
    expect((await visit(reader.page, file))?.status()).toBe(200);
    expect(await cloned("public")).toBe(true);

    await setVisibility("private");
    expect((await visit(reader.page, file))?.status()).toBe(404);
    expect(await cloned("private")).toBe(false);
    expect((await visit(stack.page, file))?.status()).toBe(200);
  });
});
