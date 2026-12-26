import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { pageUrl } from "../app/lib/docs.js";
import { docPageAt, docsAnswer } from "../app/lib/docs.server.js";
import { buildSite, DOCS_ROOT, DOCS_SOURCE_URL, readDocs, renderDoc } from "../docs-site.js";
import worker, { withMarkdownAlternate } from "../workers/app.js";

const ORIGIN = "https://fyrden.test";

const ask = (path: string, headers: Record<string, string> = {}, method = "GET") =>
  new Request(`${ORIGIN}${path}`, { method, headers });

const noApi = {
  API: {
    fetch: async () => {
      throw new Error("the documentation must not reach fyrden-api");
    },
  },
} as unknown as Env;

const fetchWeb = (request: Request) =>
  worker.fetch(request as Parameters<typeof worker.fetch>[0], noApi, {} as ExecutionContext);

async function markdownUnder(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true }))
    if (entry.isFile() && entry.name.endsWith(".md"))
      found.push(relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/"));
  return found.sort();
}

const temporary: string[] = [];
afterAll(async () => {
  await Promise.all(temporary.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function scratch(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "fyrden-docs-"));
  temporary.push(dir);
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(dir, path, ".."), { recursive: true });
    await writeFile(join(dir, path), text);
  }
  return dir;
}

const SITE = {
  "README.md":
    "# Docs\n\nThe lead.\n\n1. [Quickstart](quickstart.md): start here.\n2. [Decisions](decisions/README.md): records.\n",
  "quickstart.md": "# Quickstart\n\nGo.\n",
  "decisions/README.md": "# Decisions\n\nAll of them.\n",
  "decisions/0001-one.md": "# ADR-0001: One\n\nText.\n",
};

describe("the published documentation", () => {
  it("is exactly docs/site's Markdown files, each at its page and its .md twin", async () => {
    const sources = await markdownUnder(DOCS_ROOT);
    expect(sources).toContain("quickstart.md");
    for (const source of sources) {
      const twin = await fetchWeb(ask(`/docs/${source}`));
      expect([source, twin.status]).toEqual([source, 200]);
      expect(await twin.text()).toBe(await readFile(join(DOCS_ROOT, source), "utf8"));
    }
    const pages = sources.map((source) => docPageAt(pagePath(source))?.source);
    expect(pages).toEqual(sources);
  });

  it("serves no page and no twin for Markdown under docs/ outside docs/site", () => {
    for (const source of [
      "testing.md",
      "operations/limits.md",
      "ci/runners.md",
      "security/threat-model.md",
      "decisions/ci-log-omissions.md",
      "plans/m1.md",
      "reviews/pr-1.md",
      "review-evals/run.md",
      "spikes/probe.md",
      "research/notes.md",
    ]) {
      for (const asked of [
        `/docs/${source}`,
        `/docs/${source.slice(0, -3)}`,
        `/docs/site/${source}`,
        `/docs/../${source}`,
        `/docs/%2E%2E/${source}`,
        `/docs/decisions/..%2F..%2F${source}`,
      ]) {
        expect(docsAnswer(ask(asked))?.status ?? 404, asked).toBe(404);
        expect(docPageAt(asked.replace(/^\/docs\/?/, "")), asked).toBeUndefined();
      }
    }
  });

  it("refuses a symbolic link, inside docs/site or out of it, rather than read through it", async () => {
    const outside = await scratch({ "plans/secret.md": "# Secret\n" });
    const dir = await scratch(SITE);
    await symlink(join(outside, "plans/secret.md"), join(dir, "linked.md"));
    await expect(readDocs(dir)).rejects.toThrow(/linked\.md is a symbolic link/);
    const linkedDir = await scratch(SITE);
    await symlink(join(outside, "plans"), join(linkedDir, "plans"));
    await expect(readDocs(linkedDir)).rejects.toThrow(/plans is a symbolic link/);
  });

  it("refuses a docs root that is itself a link, or sits under a linked directory", async () => {
    const elsewhere = await scratch(SITE);
    const holder = await scratch({});
    await symlink(elsewhere, join(holder, "site"));
    await expect(readDocs(join(holder, "site"))).rejects.toThrow(/site is a symbolic link/);
    const repo = await scratch({});
    await mkdir(join(elsewhere, "docs-real"));
    await writeFile(join(elsewhere, "docs-real", "README.md"), SITE["README.md"]);
    await symlink(join(elsewhere), join(repo, "docs"));
    await expect(readDocs(join(repo, "docs", "docs-real"), repo)).rejects.toThrow(
      /docs is a symbolic link/,
    );
  });

  it("refuses a file name a URL or an attribute would not carry as is", async () => {
    for (const name of ['a"b.md', "a#b.md", "a?b.md", "a b.md", ".hidden.md"]) {
      const dir = await scratch({ ...SITE, [`decisions/${name}`]: "# Odd\n" });
      await expect(readDocs(dir), name).rejects.toThrow(/a published name is/);
    }
    expect(() => buildSite(files({ ...SITE, "decisions/x.md.md": "# X\n" }))).toThrow(
      /\/docs\/decisions\/x\.md would be read as a twin/,
    );
    expect(() => buildSite(files({ ...SITE, "decisions/x.data.md": "# X\n" }))).toThrow(
      /reads \/docs\/decisions\/x\.data as a data request/,
    );
  });

  it("reads only Markdown files, by their paths inside the directory", async () => {
    const dir = await scratch({ ...SITE, "notes.txt": "not a page", "img/logo.svg": "<svg/>" });
    expect((await readDocs(dir)).map((s) => s.path).sort()).toEqual([
      "README.md",
      "decisions/0001-one.md",
      "decisions/README.md",
      "quickstart.md",
    ]);
  });

  it("lists every page the README names, in its order, and refuses a top-level page it leaves out", async () => {
    const dir = await scratch(SITE);
    const site = buildSite(await readDocs(dir));
    expect(site.nav.map((n) => [n.source, n.label, n.summary])).toEqual([
      ["quickstart.md", "Quickstart", "start here."],
      ["decisions/README.md", "Decisions", "records."],
    ]);
    expect(site.summary).toBe("The lead.");
    expect(() => buildSite(files({ ...SITE, "orphan.md": "# Orphan\n" }))).toThrow(
      /orphan\.md is not listed/,
    );
  });

  it("refuses a page with no level-one heading, and a README link to no page", () => {
    expect(() =>
      buildSite([...files(SITE), { path: "decisions/0002-two.md", text: "Text only.\n" }]),
    ).toThrow(/decisions\/0002-two\.md has no level-one heading/);
    expect(() =>
      buildSite(
        files({ ...SITE, "README.md": `${SITE["README.md"]}3. [Gone](gone.md): no page.\n` }),
      ),
    ).toThrow(/README\.md lists gone\.md, which is no page/);
  });
});

describe("a page's links", () => {
  const sources = new Set(Object.keys(SITE));
  const href = (html: string) => /href="([^"]*)"/.exec(html)?.[1];
  const linkFrom = (from: string, target: string) =>
    href(renderDoc(`[x](${target})\n`, from, sources));

  it("go to the pages' own URLs for the published sources, anchors kept", () => {
    expect(linkFrom("README.md", "quickstart.md")).toBe("/docs/quickstart");
    expect(linkFrom("README.md", "decisions/README.md")).toBe("/docs/decisions");
    expect(linkFrom("README.md", "./decisions/0001-one.md#context")).toBe(
      "/docs/decisions/0001-one#context",
    );
    expect(linkFrom("decisions/0001-one.md", "README.md")).toBe("/docs/decisions");
    expect(linkFrom("decisions/0001-one.md", "../quickstart.md#go")).toBe("/docs/quickstart#go");
    expect(linkFrom("decisions/README.md", "../README.md")).toBe("/docs");
    expect(linkFrom("decisions/README.md", "./")).toBe("/docs/decisions");
  });

  it("go to the project's source for files outside docs/site, never to a page here", () => {
    expect(linkFrom("quickstart.md", "../operations/limits.md#quotas")).toBe(
      `${DOCS_SOURCE_URL}/blob/main/docs/operations/limits.md#quotas`,
    );
    expect(linkFrom("decisions/README.md", "../../decisions/ci-log-omissions.md")).toBe(
      `${DOCS_SOURCE_URL}/blob/main/docs/decisions/ci-log-omissions.md`,
    );
    expect(linkFrom("decisions/0001-one.md", "../../../SECURITY.md")).toBe(
      `${DOCS_SOURCE_URL}/blob/main/SECURITY.md`,
    );
    expect(linkFrom("quickstart.md", "../ci/")).toBe(`${DOCS_SOURCE_URL}/tree/main/docs/ci`);
    expect(linkFrom("quickstart.md", "missing.md")).toBe(
      `${DOCS_SOURCE_URL}/blob/main/docs/site/missing.md`,
    );
    expect(linkFrom("quickstart.md", "../../../../etc/passwd")).toBe(
      `${DOCS_SOURCE_URL}/blob/main/etc/passwd`,
    );
  });

  it("keep fragments, other sites and mail as written", () => {
    expect(linkFrom("quickstart.md", "#go")).toBe("#go");
    expect(linkFrom("quickstart.md", "https://example.com/a.md")).toBe("https://example.com/a.md");
    expect(linkFrom("quickstart.md", "mailto:a@example.com")).toBe("mailto:a@example.com");
    expect(linkFrom("quickstart.md", "//example.com/a")).toBe("//example.com/a");
  });

  it("stay safe as the user Markdown renderer makes them: raw HTML escaped, unsafe URLs dropped", () => {
    const html = renderDoc(
      '<script>alert(1)</script>\n\n[x](javascript:alert(2)) <img src=x onerror="alert(3)">\n',
      "quickstart.md",
      sources,
    );
    expect(html).not.toMatch(/<script|<img|javascript:/i);
    expect(html).toContain("&lt;script&gt;");
  });

  it("give each heading an id its anchors use, GitHub's way, numbered when repeated", () => {
    const html = renderDoc(
      "# Title\n\n## What `tools/list` shows\n\n## Repeat\n\n## Repeat\n\n### A &amp; B: c.d\n",
      "quickstart.md",
      sources,
    );
    expect(html).toContain('<h1 id="title">Title</h1>');
    expect(html).toContain('<h2 id="what-toolslist-shows">');
    expect(html).toContain('<h2 id="repeat">Repeat</h2>\n<h2 id="repeat-1">Repeat</h2>');
    expect(html).toContain('<h3 id="a--b-cd">');
    const ids = [
      ...renderDoc("# A\n\n# A\n\n# A-1\n\n# A\n", "quickstart.md", sources).matchAll(
        / id="([^"]+)"/g,
      ),
    ].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("make code blocks and tables regions the keyboard can scroll", () => {
    const html = renderDoc(
      "```sh\nls\n```\n\n| a |\n|---|\n| b |\n\n```\npwd\n```\n",
      "quickstart.md",
      sources,
    );
    expect(html).toContain('<pre tabindex="0" role="region" aria-label="Code block 1">');
    expect(html).toContain('<pre tabindex="0" role="region" aria-label="Code block 2">');
    expect(html).toContain(
      '<div class="table-scroll" tabindex="0" role="region" aria-label="Table 1"><table>',
    );
  });

  it("in the published pages each reach a page and heading that exist", async () => {
    const site = buildSite(await readDocs(DOCS_ROOT));
    const ids = new Map(
      site.pages.map((p) => [
        pageUrl(p.page),
        new Set([...p.html.matchAll(/ id="([^"]+)"/g)].map((m) => m[1])),
      ]),
    );
    const broken: string[] = [];
    for (const page of site.pages)
      for (const [, path = "", hash] of page.html.matchAll(
        / href="(\/docs[^"#]*)(?:#([^"]*))?"/g,
      )) {
        const found = ids.get(path);
        if (!found || (hash !== undefined && !found.has(hash)))
          broken.push(`${page.source}: ${path}#${hash ?? ""}`);
      }
    expect(broken).toEqual([]);
    expect(site.pages.some((p) => p.html.includes('href="/docs/security#credentials"'))).toBe(true);
  });
});

describe("the Markdown twins and llms.txt", () => {
  it("answer a page's .md with its source, naming the page, cacheable until the next deploy", async () => {
    const res = await fetchWeb(ask("/docs/quickstart.md"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Vary")).toBe("Accept");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(res.headers.get("Link")).toBe(
      `<${ORIGIN}/docs/quickstart>; rel="alternate"; type="text/html"`,
    );
    const etag = res.headers.get("ETag");
    expect(etag).toMatch(/^"[0-9a-f]{16}"$/);
    expect(await res.text()).toBe(await readFile(join(DOCS_ROOT, "quickstart.md"), "utf8"));
    const again = await fetchWeb(ask("/docs/quickstart.md", { "If-None-Match": etag ?? "" }));
    expect([again.status, again.headers.get("ETag"), await again.text()]).toEqual([304, etag, ""]);
  });

  it("name each index's twin by its README, and each README's own links reach twins", async () => {
    const index = await fetchWeb(ask("/docs/README.md"));
    expect(index.headers.get("Link")).toBe(`<${ORIGIN}/docs>; rel="alternate"; type="text/html"`);
    const decisions = await fetchWeb(ask("/docs/decisions/README.md"));
    expect(decisions.headers.get("Link")).toBe(
      `<${ORIGIN}/docs/decisions>; rel="alternate"; type="text/html"`,
    );
    for (const [, link] of (await index.text()).matchAll(/\]\(([^)#]+\.md)\)/g)) {
      const twin = new URL(link ?? "", `${ORIGIN}/docs/README.md`);
      expect([link, (await fetchWeb(new Request(twin))).status]).toEqual([link, 200]);
    }
  });

  it("answer a page asked for as Markdown with its twin, and its HTML names the twin", async () => {
    for (const [path, headers] of [
      ["/docs/quickstart?format=markdown", {}],
      ["/docs/quickstart", { Accept: "text/markdown" }],
      ["/docs/quickstart/", { Accept: "text/markdown, text/html;q=0.9" }],
      ["/docs?format=markdown", {}],
      ["/DOCS/quickstart?format=markdown", {}],
      ["/d%6fcs/quickstart?format=markdown", {}],
      ["/d%6Fcs/quickstart.md", {}],
    ] as const) {
      const res = docsAnswer(ask(path, headers));
      expect([path, res?.status, res?.headers.get("Content-Type")]).toEqual([
        path,
        200,
        "text/markdown; charset=utf-8",
      ]);
      expect(res?.headers.get("Vary")).toBe("Accept");
    }
    for (const [path, headers] of [
      ["/docs/quickstart", {}],
      ["/docs/quickstart", { Accept: "text/html,*/*;q=0.8" }],
      ["/docs/quickstart", { Accept: "text/html, text/markdown" }],
      ["/docs/nope", { Accept: "text/markdown" }],
    ] as const)
      expect(docsAnswer(ask(path, headers)), path).toBeUndefined();
  });

  it("answer HEAD with the headers alone, and leave other methods to the pages", async () => {
    const head = docsAnswer(ask("/docs/quickstart.md", {}, "HEAD"));
    expect([head?.status, head?.headers.get("Content-Type"), head?.body]).toEqual([
      200,
      "text/markdown; charset=utf-8",
      null,
    ]);
    const missing = docsAnswer(ask("/docs/nope.md", {}, "HEAD"));
    expect([missing?.status, missing?.body]).toEqual([404, null]);
    expect(docsAnswer(ask("/llms.txt", {}, "POST"))).toBeUndefined();
  });

  it("answer an unknown twin 404, and leave paths outside /docs to the rest of the site", () => {
    for (const path of ["/docs/nope.md", "/docs/Quickstart.md", "/docs/%E0.md"])
      expect(docsAnswer(ask(path))?.status, path).toBe(404);
    for (const path of ["/", "/docsx/a.md", "/alice/docs/quickstart.md", "/alice/demo/llms.txt"])
      expect(docsAnswer(ask(path)), path).toBeUndefined();
  });

  it("answer 404 for any deeper path under /docs that is no page, before a repository's routes or git", async () => {
    for (const [path, method] of [
      ["/docs/foo/issues", "GET"],
      ["/docs/foo/paths", "GET"],
      ["/docs/foo/pull/1", "GET"],
      ["/docs/foo/issues", "POST"],
      ["/Docs/foo/issues", "GET"],
      ["/d%6fcs/foo/issues", "GET"],
      ["/docs/decisions%2F0024-license", "GET"],
      ["/docs/decisions%2F0024-license.md", "GET"],
    ] as const) {
      const res = await fetchWeb(ask(path, {}, method));
      expect([path, method, res.status]).toEqual([path, method, 404]);
    }
    for (const path of [
      "/docs/decisions/0024-license.data",
      "/docs/decisions/_.data",
      "/docs/decisions/0024-license",
      "/docs/nope",
    ])
      expect(docsAnswer(ask(path)), path).toBeUndefined();
  });

  it("leave git's paths under /docs to fyrden-api, for an account that held the handle before", async () => {
    for (const [path, method] of [
      ["/docs/demo.git/info/refs?service=git-upload-pack", "GET"],
      ["/docs/demo/git-receive-pack", "POST"],
    ] as const) {
      const sent: string[] = [];
      const env = {
        API: {
          fetch: async (request: Request) => {
            sent.push(new URL(request.url).pathname);
            return new Response("refs");
          },
        },
      } as unknown as Env;
      const req = ask(path, {}, method) as Parameters<typeof worker.fetch>[0];
      const res = await worker.fetch(req, env, {} as ExecutionContext);
      expect([path, res.status, sent]).toEqual([path, 200, [new URL(path, ORIGIN).pathname]]);
    }
  });

  it("give llms.txt a validator of what it says, which differs with the origin it names", () => {
    const one = docsAnswer(ask("/llms.txt"))?.headers.get("ETag");
    const other = docsAnswer(new Request("https://other.test/llms.txt"))?.headers.get("ETag");
    expect(one).toMatch(/^"[0-9a-f]{16}"$/);
    expect(other).not.toBe(one);
    expect(docsAnswer(ask("/llms.txt"))?.headers.get("ETag")).toBe(one);
  });

  it("list every page's twin in the root llms.txt, with absolute URLs", async () => {
    const res = await fetchWeb(ask("/llms.txt"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
    const text = await res.text();
    expect(text).toMatch(/^# Fyrden\n\n> Public documentation for Fyrden/);
    const listed = [...text.matchAll(/\]\((https:\/\/fyrden\.test\/docs\/[^)]+\.md)\)/g)].map((m) =>
      m[1]?.slice(`${ORIGIN}/docs/`.length),
    );
    expect(listed.toSorted()).toEqual(await markdownUnder(DOCS_ROOT));
    expect(text).toContain(
      `- [Quickstart](${ORIGIN}/docs/quickstart.md): deploy, create the first admin and user, push a repository.`,
    );
    expect(text).toContain(`${ORIGIN}/llms-full.txt`);
  });

  it("put every page in llms-full.txt, in llms.txt's order, each after its twin's URL", async () => {
    const res = await fetchWeb(ask("/llms-full.txt"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(res.headers.get("ETag")).toMatch(/^"[0-9a-f]{16}"$/);
    const text = await res.text();
    expect(text).toMatch(/^# Fyrden\n\n> Public documentation for Fyrden/);
    const listed = [
      ...(await (await fetchWeb(ask("/llms.txt"))).text()).matchAll(
        /\]\((https:\/\/fyrden\.test\/docs\/[^)]+\.md)\)/g,
      ),
    ].map((m) => m[1]);
    const sources = [...text.matchAll(/^Source: (\S+)$/gm)].map((m) => m[1]);
    expect(sources).toEqual(listed);
    for (const source of await markdownUnder(DOCS_ROOT)) {
      const markdown = await readFile(join(DOCS_ROOT, source), "utf8");
      expect(text).toContain(`Source: ${ORIGIN}/docs/${source}\n\n${markdown}`);
    }
    const head = await fetchWeb(ask("/llms-full.txt", {}, "HEAD"));
    expect([head.status, await head.text()]).toEqual([200, ""]);
  });
});

describe("the documentation's pages", () => {
  it("find each page by its path, the index and a directory's README by the directory", () => {
    expect(docPageAt("")?.source).toBe("README.md");
    expect(docPageAt("quickstart")?.source).toBe("quickstart.md");
    expect(docPageAt("quickstart/")?.source).toBe("quickstart.md");
    expect(docPageAt("decisions")?.source).toBe("decisions/README.md");
    expect(docPageAt("decisions/0001-product-scope-audience-and-scale")?.source).toBe(
      "decisions/0001-product-scope-audience-and-scale.md",
    );
    for (const missing of [
      "README",
      "quickstart.md",
      "quickstart.md/",
      "decisions/README",
      "Quickstart",
      "nope",
      ".",
    ])
      expect(docPageAt(missing), missing).toBeUndefined();
  });

  it("name their twin in each HTML answer, which Accept selects", () => {
    const html = () => new Response("<html></html>", { headers: { "Content-Type": "text/html" } });
    for (const [path, twin] of [
      ["/docs/quickstart", "/docs/quickstart.md"],
      ["/docs/quickstart/", "/docs/quickstart.md"],
      ["/docs", "/docs/README.md"],
      ["/docs/decisions", "/docs/decisions/README.md"],
      ["/d%6fcs/quickstart", "/docs/quickstart.md"],
    ] as const) {
      const res = withMarkdownAlternate(ask(path), html());
      expect([path, res.headers.get("Link")]).toEqual([
        path,
        `<${ORIGIN}${twin}>; rel="alternate"; type="text/markdown"`,
      ]);
      expect(res.headers.get("Vary")).toBe("Accept");
    }
    expect(withMarkdownAlternate(ask("/docs/nope"), html()).headers.get("Link")).toBeNull();
  });
});

function pagePath(source: string): string {
  const page = source.replace(/(^|\/)README\.md$/, "").replace(/\.md$/, "");
  return page;
}

function files(record: Record<string, string>) {
  return Object.entries(record).map(([path, text]) => ({ path, text }));
}
