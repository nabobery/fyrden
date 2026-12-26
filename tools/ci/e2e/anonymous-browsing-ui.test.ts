// Needs `pnpm --filter @fyrden/web build` first (turbo does it).
// A signed-out visitor where the deployment serves anonymous reads: a public
// repository's home, a pull request and an issue are shown with no way to
// write but signing in, and a private repository sends the visitor to sign
// in exactly as a missing one does.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { see, startWebStack, type WebStack } from "./web-stack.js";

const OWNER = "ada";

let stack: WebStack;

async function repoWithConversation(name: string, visibility: "public" | "private") {
  const path = `/repos/${OWNER}/${name}`;
  await stack.rest("POST", "/user/repos", { name });
  const first = await stack.rest<{ commit: { sha: string } }>("POST", `${path}/file-commits`, {
    branch: "main",
    message: "first",
    changes: [
      { path: "README.md", content: `# ${name}\n\nRead me first.\n` },
      { path: "a.txt", content: "a\n" },
    ],
  });
  await stack.rest("POST", `${path}/git/refs`, {
    ref: "refs/heads/topic",
    sha: first.commit.sha,
  });
  await stack.rest("POST", `${path}/file-commits`, {
    branch: "topic",
    message: "second",
    changes: [{ path: "a.txt", content: "a\nb\n" }],
  });
  await stack.rest("POST", `${path}/pulls`, {
    title: `Change ${name}`,
    head: "topic",
    base: "main",
  });
  await stack.rest("POST", `${path}/issues`, { title: `Broken ${name}` });
  await stack.rest("POST", `${path}/issues/2/comments`, { body: `Seen in ${name}.` });
  if (visibility === "public") await stack.rest("PUT", `${path}/visibility`, { visibility });
}

beforeAll(async () => {
  stack = await startWebStack(OWNER, {
    signIn: false,
    vars: { FYRDEN_ANONYMOUS_READS: "on" },
  });
  await repoWithConversation("shown", "public");
  await repoWithConversation("hidden", "private");
}, 180_000);

afterAll(async () => {
  await stack?.stop();
});

describe("signed-out browsing", () => {
  it("shows a public repository's home, a pull request and an issue, with no way to write but signing in", async () => {
    const { page, close } = await stack.open();
    try {
      const home = await page.goto(`${stack.origin}/${OWNER}/shown`);
      expect(home?.status()).toBe(200);
      await see(page.getByText("Read me first.")).toBeVisible();
      await see(page.getByRole("link", { name: "a.txt" })).toBeVisible();
      await see(page.getByRole("link", { name: "Add a file" })).toHaveCount(0);

      const pull = await page.goto(`${stack.origin}/${OWNER}/shown/pull/1`);
      expect(pull?.status()).toBe(200);
      await see(page.getByRole("heading", { name: /Change shown/ })).toBeVisible();
      await see(page.getByText("to join this conversation.")).toBeVisible();
      await see(page.getByRole("link", { name: "Sign in", exact: true }).last()).toHaveAttribute(
        "href",
        `/auth/sign-in?return_to=${encodeURIComponent(`/${OWNER}/shown/pull/1`)}`,
      );
      await see(page.getByRole("button", { name: "Comment", exact: true })).toHaveCount(0);
      await see(page.getByRole("button", { name: /^Merge|^Squash|^Rebase/ })).toHaveCount(0);

      const issue = await page.goto(`${stack.origin}/${OWNER}/shown/issues/2`);
      expect(issue?.status()).toBe(200);
      await see(page.getByRole("heading", { name: /Broken shown/ })).toBeVisible();
      await see(page.getByText("Seen in shown.")).toBeVisible();
      await see(page.getByText("to join this conversation.")).toBeVisible();
      await see(page.getByRole("button", { name: "Comment", exact: true })).toHaveCount(0);
    } finally {
      await close();
    }
  });

  it("sends a signed-out visitor to sign in from a private repository, as from a missing one", async () => {
    const { page, close } = await stack.open();
    try {
      for (const path of [
        `/${OWNER}/hidden`,
        `/${OWNER}/hidden/pull/1`,
        `/${OWNER}/hidden/issues/2`,
        `/${OWNER}/missing`,
        `/${OWNER}/missing/pull/1`,
      ]) {
        const answered = await fetch(`${stack.origin}${path}`, { redirect: "manual" });
        expect([path, answered.status, answered.headers.get("Location")]).toEqual([
          path,
          302,
          `/auth/sign-in?return_to=${encodeURIComponent(path)}`,
        ]);
        await page.goto(`${stack.origin}${path}`);
        expect(new URL(page.url()).pathname).toBe("/auth/sign-in");
        expect(await page.content()).not.toContain("Read me first.");
      }
    } finally {
      await close();
    }
  });
});
