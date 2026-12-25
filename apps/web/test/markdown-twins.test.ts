import { markdownTwinOf, twinnedPage } from "@fyrden/api-contract/markdown-twins";
import { SESSION_COOKIE } from "@fyrden/api-contract/session";
import { describe, expect, it } from "vitest";
import worker, { withMarkdownAlternate } from "../workers/app.js";

const ORIGIN = "https://fyrden.test";

const ask = (path: string, headers: Record<string, string> = {}, method = "GET") =>
  new Request(`${ORIGIN}${path}`, { method, headers });

/** The request fyrden-api got for `request`, through the web Worker. */
async function forwarded(request: Request): Promise<Request | undefined> {
  const seen: Request[] = [];
  const env = {
    API: {
      fetch: async (sent: Request) => {
        seen.push(sent);
        return new Response("# twin\n", {
          headers: { "Content-Type": "text/markdown; charset=utf-8" },
        });
      },
    },
  } as unknown as Env;
  await worker.fetch(request as Parameters<typeof worker.fetch>[0], env, {} as ExecutionContext);
  return seen[0];
}

describe("the Markdown twins' routing", () => {
  it("sends llms.txt, the .md suffixes and a page asked for as Markdown to fyrden-api, at its own URL", async () => {
    const md = { Accept: "text/markdown" };
    for (const [path, headers] of [
      ["/alice/demo/llms.txt", {}],
      ["/alice/demo/issues/12.md", {}],
      ["/alice/demo/pull/3.md", {}],
      ["/alice/demo?format=markdown", {}],
      ["/alice/demo/issues/12?format=markdown", {}],
      ["/alice/demo/pull/3?format=markdown", {}],
      ["/alice/demo", md],
      ["/alice/demo/issues/12", md],
      ["/alice/demo/pull/3", md],
      ["/alice/demo", { Accept: "text/markdown, text/html;q=0.9" }],
      // As React Router matches the pages: a trailing slash, static segments in any case.
      ["/alice/demo/", md],
      ["/alice/demo.data/?format=markdown", {}],
      ["/alice/demo/issues/1/", md],
      ["/alice/demo/Issues/1?format=markdown", {}],
      ["/alice/demo/PULL/3", md],
      ["/alice/d%65mo?format=markdown", {}],
      ["/alice/demo/issues/1//?format=markdown", {}],
      ["/alice/demo///", md],
      ["/alice/demo/Issues/1.md", {}],
      ["/alice/demo/PULL/3.md", {}],
      ["/alice/demo%2Edata?format=markdown", {}],
    ] as const) {
      const sent = await forwarded(ask(path, headers));
      // Unchanged, so a DPoP proof's htu still names it.
      expect([path, sent?.url, sent?.method]).toEqual([path, `${ORIGIN}${path}`, "GET"]);
    }
  });

  it("matches a path ending in a long run of slashes, or with one inside, without backtracking", () => {
    const run = "/".repeat(200_000);
    expect(twinnedPage(`/alice/demo${run}`)).toMatchObject({
      kind: "repo",
      owner: "alice",
      repo: "demo",
    });
    expect(twinnedPage(`/alice/demo${run}x`)).toBeUndefined();
  });

  it("keeps the pages for browsers, files and every other path", () => {
    const browser = {
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    };
    for (const [path, headers] of [
      ["/alice/demo", browser],
      ["/alice/demo", { Accept: "*/*" }],
      ["/alice/demo", {}],
      ["/alice/demo", { Accept: "text/html, text/markdown" }],
      ["/alice/demo", { Accept: "text/markdown;q=0" }],
      // No .md suffix but on an issue's or a pull request's page, never on files.
      ["/alice/demo/blob/main/README.md", {}],
      ["/alice/demo/raw/main/README.md", {}],
      ["/alice/demo/tree/main/docs.md", {}],
      ["/alice/demo.md", {}],
      ["/alice/demo/issues.md", {}],
      ["/alice/demo/issues/x.md", {}],
      ["/alice/demo/pulls/3.md", {}],
      ["/alice/demo/blob/main/README.md?format=markdown", {}],
      ["/alice/demo/issues/12/labels?format=markdown", {}],
      // Reserved first segments are the web's own pages, not repositories.
      ["/settings/tokens?format=markdown", {}],
      ["/notifications/digests", { Accept: "text/markdown" }],
      ["/settings/x/llms.txt", {}],
      ["/s%65ttings/tokens?format=markdown", {}],
      ["/S%45TTINGS/tokens", { Accept: "text/markdown" }],
      // Names no repository, issue or pull request page takes.
      ["/alice/a%2Fb?format=markdown", {}],
      ["/alice/demo.GIT?format=markdown", {}],
      ["/alice/demo.git/llms.txt", {}],
      ["/alice/demo/issues/01?format=markdown", {}],
      ["/alice/demo/issues/01.md", {}],
      ["/alice/demo/pull/0.md", {}],
      ["/alice/demo/issues/99999999999999999?format=markdown", {}],
      ["/al%ice/demo?format=markdown", {}],
      ["/-alice/demo?format=markdown", {}],
      // A data request for /alice/demo, not the page of a repository named demo.data.
      ["/alice/demo.data?format=markdown", {}],
      // Exact forms stay exact: a slash after them is a page's path, not theirs.
      ["/alice/demo/llms.txt/", {}],
      ["/alice/demo/issues/1.md/", {}],
      ["/alice/demo//issues/1?format=markdown", {}],
    ] as const)
      expect([path, markdownTwinOf(ask(path, headers))]).toEqual([path, undefined]);
    expect(markdownTwinOf(ask("/alice/demo/llms.txt", {}, "POST"))).toBe(undefined);
  });

  it("negotiates Accept by each type's most specific range (RFC 9110 12.5.1), HTML on a tie", () => {
    for (const [accept, twin] of [
      ["text/markdown", true],
      ["text/markdown, text/html;q=0.9", true],
      ["text/markdown, */*;q=0.1", true],
      ["text/markdown;charset=utf-8", true],
      ['text/markdown;charset="utf-8", text/html;q=0.5', true],
      ['text/markdown;charset="UTF-8"', true],
      ["text/markdown;q=0.5;ext=1, text/html;q=0.4", true],
      ["TEXT/Markdown; Q=0.6, text/*;q=0.5", true],
      ["text/*;q=0.9, text/markdown;q=0.1", false],
      ["text/html;q=0.1, text/*;q=0.9", true],
      ["*/*", false],
      ["text/*", false],
      ["*/*;q=0.5, text/markdown;q=0.5", false],
      ["text/markdown;q=0", false],
      ["text/markdown;q=0, */*", false],
      ["text/html;q=0, text/markdown;q=0", false],
      ["text/html;q=0", false],
      ["text/markdown;q=0.001, text/html;q=0", true],
      ["text/markdown;variant=CommonMark, text/html;q=0.5", false],
      ["", false],
    ] as const)
      expect([
        accept,
        markdownTwinOf(ask("/alice/demo", { Accept: accept })) !== undefined,
      ]).toEqual([accept, twin]);
  });

  it("takes a twin before the API's own paths: a repository named as the artifact service", async () => {
    const sent = await forwarded(
      ask("/twirp/github.actions.results.api.v1.ArtifactService/issues/1.md", {
        Cookie: `${SESSION_COOKIE}=s`,
      }),
    );
    expect(sent?.headers.get("X-Fyrden-Session")).toBe("1");
    expect(
      markdownTwinOf(ask("/twirp/github.actions.results.api.v1.ArtifactService/llms.txt")),
    ).toMatchObject({ kind: "llms", owner: "twirp" });
  });

  it("never passes on a session marker the caller sent", async () => {
    const supplied = { "X-Fyrden-Session": "1" };
    const malformed = await forwarded(
      ask("/alice/demo/llms.txt", {
        ...supplied,
        Authorization: "Basic !!!",
        Cookie: `${SESSION_COOKIE}=s`,
      }),
    );
    expect(malformed?.headers.get("X-Fyrden-Session")).toBe(null);
    expect(malformed?.headers.get("Authorization")).toBe("Basic !!!");
    const noCookie = await forwarded(ask("/alice/demo/llms.txt", supplied));
    expect(noCookie?.headers.get("X-Fyrden-Session")).toBe(null);
    const odd = await forwarded(
      ask("/alice/demo/llms.txt", { "X-Fyrden-Session": "0", Cookie: `${SESSION_COOKIE}=s` }),
    );
    expect(odd?.headers.get("X-Fyrden-Session")).toBe("1");
  });

  it("forwards the caller's own credential: a bearer token, or the session cookie as a session", async () => {
    const bearer = await forwarded(
      ask("/alice/demo/issues/1.md", { Authorization: "Bearer t", "CF-Connecting-IP": "x" }),
    );
    expect(bearer?.url).toBe(`${ORIGIN}/alice/demo/issues/1.md`);
    expect(bearer?.headers.get("Authorization")).toBe("Bearer t");
    expect(bearer?.headers.get("CF-Connecting-IP")).toBe("x");
    expect(bearer?.headers.get("X-Fyrden-Session")).toBe(null);

    const session = await forwarded(
      ask("/alice/demo?format=markdown", { Cookie: `theme=dark; ${SESSION_COOKIE}=s` }),
    );
    expect(session?.url).toBe(`${ORIGIN}/alice/demo?format=markdown`);
    expect(session?.headers.get("X-Fyrden-Session")).toBe("1");
    expect(session?.headers.get("Cookie")).toContain(`${SESSION_COOKIE}=s`);

    const neither = await forwarded(ask("/alice/demo/llms.txt", { Cookie: "theme=dark" }));
    expect(neither?.headers.get("X-Fyrden-Session")).toBe(null);
    const both = await forwarded(
      ask("/alice/demo/llms.txt", { Authorization: "Bearer t", Cookie: `${SESSION_COOKIE}=s` }),
    );
    expect(both?.headers.get("X-Fyrden-Session")).toBe(null);
  });

  it("names a page's Markdown twin, varying with Accept, on its HTML answer only", () => {
    const html = () =>
      new Response("<html></html>", {
        headers: { "Content-Type": "text/html", "Cache-Control": "private, no-store" },
      });
    for (const [path, twin] of [
      ["/alice/demo", `${ORIGIN}/alice/demo?format=markdown`],
      ["/alice/demo/issues/12", `${ORIGIN}/alice/demo/issues/12.md`],
      ["/alice/demo/pull/3", `${ORIGIN}/alice/demo/pull/3.md`],
      ["/alice/demo%2Edata", `${ORIGIN}/alice/demo%2Edata?format=markdown`],
      ["/alice/demo.data/", `${ORIGIN}/alice/demo%2Edata?format=markdown`],
      ["/alice/demo.data/issues/1", `${ORIGIN}/alice/demo.data/issues/1.md`],
    ] as const) {
      // Each advertised twin is the twin of the page that names it.
      expect([path, markdownTwinOf(ask(twin.slice(ORIGIN.length)))]).toEqual([
        path,
        expect.objectContaining({ repo: path.includes("data") ? "demo.data" : "demo" }),
      ]);
      const res = withMarkdownAlternate(ask(path), html());
      expect([path, res.headers.get("Link")]).toEqual([
        path,
        `<${twin}>; rel="alternate"; type="text/markdown"`,
      ]);
      expect(res.headers.get("Vary")).toBe("Accept");
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    }
    for (const path of ["/alice/demo/blob/main/README.md", "/alice/demo/issues", "/settings/x"]) {
      const res = withMarkdownAlternate(ask(path), html());
      expect([path, res.headers.get("Link"), res.headers.get("Vary")]).toEqual([path, null, null]);
    }
    const data = withMarkdownAlternate(
      ask("/alice/demo"),
      new Response("x", { headers: { "Content-Type": "text/x-script" } }),
    );
    expect(data.headers.get("Link")).toBe(null);
    const moved = withMarkdownAlternate(ask("/alice/demo"), Response.redirect(`${ORIGIN}/`, 302));
    expect(moved.status).toBe(302);
  });
});
