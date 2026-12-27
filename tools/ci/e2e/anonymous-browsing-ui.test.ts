// Needs `pnpm --filter @fyrden/web build` first (turbo does it).
// A signed-out visitor where the deployment serves anonymous reads: a public
// repository's home, a pull request and an issue are shown with no way to
// write but signing in, and a private repository sends the visitor to sign
// in exactly as a missing one does.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { holdRoute, see, startWebStack, visit, type WebStack } from "./web-stack.js";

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

  it("offers sign-in for restricted file actions and copies visible text without a raw request", async () => {
    const { page, close } = await stack.open();
    try {
      const home = `${stack.origin}/${OWNER}/shown`;
      await visit(page, home);
      await page.getByRole("link", { name: "Go to file" }).click();
      const finder = page.getByRole("dialog", { name: "Go to file" });
      await see(finder.getByRole("link", { name: "Sign in" })).toHaveAttribute(
        "href",
        /^\/auth\/sign-in\?/,
      );
      await see(finder).not.toContainText("No files match");
      await see(finder.getByRole("button", { name: "Retry" })).toHaveCount(0);
      await finder.getByRole("button", { name: "Close" }).click();
      const raw: string[] = [];
      page.on("request", (request) => {
        if (request.url().startsWith(`${home}/raw/`)) raw.push(request.url());
      });
      await page.getByRole("link", { name: "a.txt" }).click();
      const copy = page.getByRole("button", { name: "Copy file" });
      await see(copy).toBeVisible();
      await page.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", {
          value: {
            writeText: async (text: string) => {
              if (text !== "a\n") throw new Error("Unexpected copy text");
            },
          },
        });
      });
      await copy.click();
      await see(page.getByText("Copied.", { exact: true })).toBeAttached();
      expect(raw).toEqual([]);
      await page.getByRole("link", { name: "Sign in for raw" }).click();
      await see(page).toHaveURL(/\/auth\/sign-in\?/);
      const target = new URL(page.url()).searchParams.get("return_to");
      expect(target).toBe(`/${OWNER}/shown/raw/main/a.txt/`);
    } finally {
      await close();
    }
  });

  it("delays navigation progress until 180 ms and cancels it on fast transitions", async () => {
    const { page, close } = await stack.open();
    try {
      await page.clock.install({ time: new Date("2026-01-01T00:00:00Z") });
      await page.clock.pauseAt(new Date("2026-01-01T00:00:01Z"));
      await visit(page, `${stack.origin}/${OWNER}/shown/issues`);
      const tabs = page.getByRole("navigation", { name: "Repository" });
      const openTab = (name: string) => tabs.getByRole("link", { name }).dispatchEvent("click");
      const progress = page.getByRole("progressbar", { name: "Loading page" });
      const held = await holdRoute(page, /\/pulls\.data(?:\?|$)/);
      try {
        await openTab("Pull requests");
        await held.arrived;
        await page.clock.runFor(179);
        expect(await progress.count()).toBe(0);
        await page.clock.runFor(1);
        await see(progress).toHaveCount(1);
      } finally {
        await held.release();
      }
      await see(page.getByRole("link", { name: "Change shown" })).toBeVisible();
      await see(progress).toHaveCount(0);
      await openTab("Issues");
      await see(page.getByRole("link", { name: "Broken shown" })).toBeVisible();
      await page.clock.runFor(180);
      expect(await progress.count()).toBe(0);
    } finally {
      await close();
    }
  });

  it("refreshes the viewer and new list while reusing repository data across tabs", async () => {
    const { page, close } = await stack.open();
    try {
      await visit(page, `${stack.origin}/${OWNER}/shown/issues`);
      await see(page.getByRole("link", { name: "Broken shown" })).toBeVisible();
      await see(page.locator("footer.site")).toContainText(/API RPC version \d+/);
      const requests: URL[] = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname === `/${OWNER}/shown/pulls.data`) requests.push(url);
      });
      await page
        .getByRole("navigation", { name: "Repository" })
        .getByRole("link", { name: "Pull requests" })
        .click();
      await see(page.getByRole("link", { name: "Change shown" })).toBeVisible();
      await see(page.locator("footer.site")).toContainText("API RPC version ?");
      expect(requests.map((url) => url.searchParams.get("_routes"))).toEqual([
        "root,routes/repo.pulls",
      ]);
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
        const url = `${stack.origin}${path}`;
        const [answered] = await Promise.all([page.waitForResponse(url), page.goto(url)]);
        expect([path, answered.status(), await answered.headerValue("Location")]).toEqual([
          path,
          302,
          `/auth/sign-in?return_to=${encodeURIComponent(path)}`,
        ]);
        expect(new URL(page.url()).pathname).toBe("/auth/sign-in");
        expect(await page.content()).not.toContain("Read me first.");
      }
    } finally {
      await close();
    }
  });
});
