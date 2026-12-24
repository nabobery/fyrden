// Needs `pnpm --filter @fyrden/web build` first (turbo does it).
//
// A repository's llms.txt and the Markdown twins of its pages, at the web origin through the
// real service binding, as an agent reads them: with a bearer token, with no credential where
// the deployment serves anonymous reads, and in a signed-in browser with its session cookie.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startWebStack, type WebStack } from "./web-stack.js";

const OWNER = "ada";

let stack: WebStack;
let sha = "";

beforeAll(async () => {
  stack = await startWebStack(OWNER, { vars: { FYRDEN_ANONYMOUS_READS: "on" } });
  for (const name of ["shown", "hidden"]) {
    await stack.rest("POST", "/user/repos", { name });
    await stack.rest("POST", `/repos/${OWNER}/${name}/file-commits`, {
      branch: "main",
      message: "first",
      changes: [{ path: "README.md", content: "# Shown\n\nRead me.\n" }],
    });
    await stack.rest("POST", `/repos/${OWNER}/${name}/issues`, {
      title: "Broken",
      body: "It breaks.",
    });
  }
  await stack.rest("PUT", `/repos/${OWNER}/shown/visibility`, { visibility: "public" });
  sha = (
    await stack.rest<{ commit: { sha: string } }>("GET", `/repos/${OWNER}/shown/branches/main`)
  ).commit.sha;
}, 180_000);

afterAll(async () => {
  await stack?.stop();
});

const at = (path: string, headers: Record<string, string> = {}) =>
  fetch(`${stack.origin}${path}`, { headers, redirect: "manual" });

describe("Markdown twins at the web origin", () => {
  it("serves an agent with a bearer token the repository at one commit, its llms.txt and an issue", async () => {
    const bearer = { Authorization: `Bearer ${stack.token}` };
    const repo = await at(`/${OWNER}/hidden?format=markdown`, bearer);
    expect(repo.status).toBe(200);
    expect(repo.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
    expect(repo.headers.get("Vary")).toBe("Accept");
    expect(repo.headers.get("Cache-Control")).toBe("no-store");
    expect(repo.headers.get("Link")).toBe(
      `<${stack.origin}/${OWNER}/hidden>; rel="alternate"; type="text/html"`,
    );
    expect(await repo.text()).toContain("Read me.");
    const negotiated = await at(`/${OWNER}/shown`, { ...bearer, Accept: "text/markdown" });
    expect(await negotiated.text()).toContain(sha);
    const llms = await at(`/${OWNER}/shown/llms.txt`, bearer);
    expect([llms.status, (await llms.text()).includes(sha)]).toEqual([200, true]);
    const issue = await at(`/${OWNER}/hidden/issues/1.md`, bearer);
    expect([issue.status, (await issue.text()).includes("It breaks.")]).toEqual([200, true]);
  });

  it("serves no credential only the public repository's summary, never a sign-in redirect", async () => {
    const shown = await at(`/${OWNER}/shown/llms.txt`);
    expect(shown.status).toBe(200);
    const text = await shown.text();
    expect(text).toContain(`# ${OWNER}/shown`);
    expect(text).not.toContain(sha);
    const hidden = await at(`/${OWNER}/hidden?format=markdown`);
    const missing = await at(`/${OWNER}/missing?format=markdown`);
    expect([hidden.status, missing.status]).toEqual([404, 404]);
    expect(
      (await hidden.text()).replace("hidden", "<name>").replace(/"request_id":"[^"]*"/, ""),
    ).toBe((await missing.text()).replace("missing", "<name>").replace(/"request_id":"[^"]*"/, ""));
    const issue = await at(`/${OWNER}/shown/issues/1.md`);
    expect([issue.status, issue.headers.get("Location")]).toEqual([404, null]);
  });

  it("reads as the signed-in browser's session, and names the twin on the HTML page", async () => {
    const twin = await stack.page.request.get(`${stack.origin}/${OWNER}/hidden/issues/1.md`);
    expect(twin.status()).toBe(200);
    expect(await twin.text()).toContain("It breaks.");
    const page = await stack.page.request.get(`${stack.origin}/${OWNER}/shown`, {
      headers: { Accept: "text/html" },
    });
    expect(page.status()).toBe(200);
    expect(page.headers()["content-type"]).toContain("text/html");
    expect(page.headers().link).toBe(
      `<${stack.origin}/${OWNER}/shown?format=markdown>; rel="alternate"; type="text/markdown"`,
    );
    expect(page.headers().vary).toContain("Accept");
  });
});
