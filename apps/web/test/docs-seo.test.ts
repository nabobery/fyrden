import { describe, expect, it } from "vitest";
import { pageUrl } from "../app/lib/docs.js";
import { docs, docsAnswer, robotsText, sitemapXml } from "../app/lib/docs.server.js";
import { loader, meta } from "../app/routes/docs.js";
import { buildSite, DOCS_ROOT, DOCS_SOURCE_URL, readDocs } from "../docs-site.js";
import worker from "../workers/app.js";

type Descriptor = Record<string, unknown>;

const ORIGINS = ["https://fyrden.test", "http://localhost:8787"] as const;

const headOf = (origin: string, path: string): Descriptor[] => {
  const loaderData = loader({
    params: { "*": path.replace(/^\/docs\/?/, "") },
    request: new Request(`${origin}${path}`),
  } as unknown as Parameters<typeof loader>[0]);
  return meta({ loaderData } as unknown as Parameters<typeof meta>[0]) as Descriptor[];
};

const named = (head: Descriptor[], key: "name" | "property", value: string) =>
  head.find((d) => d[key] === value)?.content;
const linked = (head: Descriptor[], rel: string) =>
  head.filter((d) => d.tagName === "link" && d.rel === rel);
const ldOf = (head: Descriptor[]) =>
  head.flatMap((d) => ("script:ld+json" in d ? [d["script:ld+json"] as Descriptor] : []));

const files = (sources: Record<string, string>) =>
  Object.entries(sources).map(([path, text]) => ({ path, text }));

const SITE = {
  "README.md":
    "# Docs\n\nThe lead, with `code` & a [link](quickstart.md).\n\n1. [Quickstart](quickstart.md): start here.\n",
  "quickstart.md": `# Quickstart\n\n## Before\n\n${"word ".repeat(60)}end.\n\nSecond paragraph.\n`,
};

describe("a docs page's description", () => {
  it("is its first paragraph as plain text, entities decoded", () => {
    const site = buildSite(files(SITE));
    expect(site.pages.find((p) => p.source === "README.md")?.description).toBe(
      "The lead, with code & a link.",
    );
  });

  it("is cut at a word to at most 160 characters, an ellipsis marking the cut", () => {
    const description = buildSite(files(SITE)).pages.find(
      (p) => p.source === "quickstart.md",
    )?.description;
    expect(description?.length).toBeLessThanOrEqual(160);
    expect(description).toMatch(/^word word .* word…$/);
  });

  const describedAs = (body: string) =>
    buildSite(files({ "README.md": `# Docs\n\n${body}\n` })).pages[0]?.description;

  it("decodes each entity once, leaving text that merely looks like one", () => {
    expect(describedAs("Write `&#65;` or `&amp;` or `&#1114112;` literally.")).toBe(
      "Write &#65; or &amp; or &#1114112; literally.",
    );
  });

  it("skips a first paragraph with no text, such as an image alone", () => {
    expect(describedAs("![Fyrden](logo.svg)\n\nThe real lead.")).toBe("The real lead.");
  });

  it("cuts long text with no space, and never inside a character", () => {
    expect(describedAs("x".repeat(200))).toBe(`${"x".repeat(159)}…`);
    const cut = describedAs(`${"a".repeat(157)}🙂${" more".repeat(10)}`) ?? "";
    expect(cut.length).toBeLessThanOrEqual(160);
    expect(cut).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("is there, and short enough for a result snippet, on every published page", async () => {
    const site = buildSite(await readDocs(DOCS_ROOT));
    const missing = site.pages.filter((p) => !p.description || p.description.length > 160);
    expect(missing.map((p) => p.source)).toEqual([]);
  });
});

describe("a docs page's head", () => {
  it("names its title, description, canonical URL and Markdown twin at the request's origin", () => {
    for (const origin of ORIGINS) {
      const head = headOf(origin, "/docs/quickstart");
      const page = docs.pages.find((p) => p.source === "quickstart.md");
      expect(head.find((d) => "title" in d)?.title).toBe("Quickstart · Docs · Fyrden");
      expect(named(head, "name", "description")).toBe(page?.description);
      expect(linked(head, "canonical").map((d) => d.href)).toEqual([`${origin}/docs/quickstart`]);
      expect(linked(head, "alternate")).toEqual([
        {
          tagName: "link",
          rel: "alternate",
          type: "text/markdown",
          href: `${origin}/docs/quickstart.md`,
        },
      ]);
    }
  });

  it("canonicalises a trailing slash and the index to one URL each", () => {
    const origin = ORIGINS[0];
    expect(linked(headOf(origin, "/docs/quickstart/"), "canonical")[0]?.href).toBe(
      `${origin}/docs/quickstart`,
    );
    const index = headOf(origin, "/docs");
    expect(linked(index, "canonical")[0]?.href).toBe(`${origin}/docs`);
    expect(linked(index, "alternate")[0]?.href).toBe(`${origin}/docs/README.md`);
  });

  it("gives Open Graph and Twitter cards with the social preview at the request's origin", () => {
    for (const origin of ORIGINS) {
      const head = headOf(origin, "/docs/agents-and-mcp");
      const image = named(head, "property", "og:image");
      expect(image).toMatch(new RegExp(`^${origin}/.*social-preview.*\\.png$`));
      expect(named(head, "property", "og:title")).toBe("Agents and MCP");
      expect(named(head, "property", "og:description")).toBe(named(head, "name", "description"));
      expect(named(head, "property", "og:url")).toBe(`${origin}/docs/agents-and-mcp`);
      expect(named(head, "property", "og:type")).toBe("article");
      expect(named(head, "property", "og:site_name")).toBe("Fyrden");
      expect(named(head, "property", "og:image:width")).toBe("1280");
      expect(named(head, "property", "og:image:height")).toBe("640");
      expect(named(head, "property", "og:image:alt")).toBeTruthy();
      expect(named(head, "name", "twitter:card")).toBe("summary_large_image");
      expect(named(head, "name", "twitter:title")).toBe("Agents and MCP");
      expect(named(head, "name", "twitter:description")).toBe(named(head, "name", "description"));
      expect(named(head, "name", "twitter:image")).toBe(image);
      expect(named(head, "name", "twitter:image:alt")).toBe(
        named(head, "property", "og:image:alt"),
      );
    }
    expect(named(headOf(ORIGINS[0], "/docs"), "property", "og:type")).toBe("website");
  });

  it("describes the index as the source code and each page as a technical article, in JSON-LD", () => {
    const origin = ORIGINS[1];
    const [index] = ldOf(headOf(origin, "/docs"));
    expect(index).toMatchObject({
      "@context": "https://schema.org",
      "@type": "SoftwareSourceCode",
      name: "Fyrden",
      url: `${origin}/docs`,
      codeRepository: DOCS_SOURCE_URL,
      license: "https://www.apache.org/licenses/LICENSE-2.0",
      programmingLanguage: "TypeScript",
      description: docs.summary,
    });
    const [article] = ldOf(headOf(origin, "/docs/quickstart"));
    expect(article).toMatchObject({
      "@context": "https://schema.org",
      "@type": "TechArticle",
      headline: "Quickstart",
      url: `${origin}/docs/quickstart`,
      mainEntityOfPage: `${origin}/docs/quickstart`,
      inLanguage: "en",
      about: { "@type": "SoftwareSourceCode", name: "Fyrden", codeRepository: DOCS_SOURCE_URL },
    });
    expect(article?.image).toBe(named(headOf(origin, "/docs/quickstart"), "property", "og:image"));
    expect(ldOf(headOf(origin, "/docs/quickstart"))).toHaveLength(1);
  });
});

describe("the published pages' structure", () => {
  it("has one level-one heading first on each page, and no heading level skipped", async () => {
    const site = buildSite(await readDocs(DOCS_ROOT));
    const wrong: string[] = [];
    for (const page of site.pages) {
      const levels = [...page.html.matchAll(/<h([1-6])[ >]/g)].map((m) => Number(m[1]));
      if (levels[0] !== 1 || levels.filter((l) => l === 1).length !== 1)
        wrong.push(`${page.source}: level-one headings ${levels.filter((l) => l === 1).length}`);
      levels.forEach((level, i) => {
        const before = levels[i - 1];
        if (before !== undefined && level > before + 1)
          wrong.push(`${page.source}: h${before} then h${level}`);
      });
    }
    expect(wrong).toEqual([]);
  });

  const withoutAlt = (pages: readonly { source: string; html: string }[]) =>
    pages.flatMap((page) =>
      [...page.html.matchAll(/<img\b[^>]*>/g)]
        .filter(([tag]) => !/\salt="[^"]+"/.test(tag))
        .map(([tag]) => `${page.source}: ${tag}`),
    );

  it("finds an image with no text alternative", () => {
    const site = buildSite(
      files({ "README.md": "# Docs\n\nLead.\n\n![](bare.png) ![Logo](named.png)\n" }),
    );
    expect(withoutAlt(site.pages)).toEqual(['README.md: <img src="bare.png" alt="" />']);
  });

  it("gives every image a text alternative", async () => {
    expect(withoutAlt(buildSite(await readDocs(DOCS_ROOT)).pages)).toEqual([]);
  });
});

/** Google's reading of robots.txt: the longest matching rule wins, Allow on a tie; `$` ends a path. */
function allowedBy(robots: string, path: string): boolean {
  let best: { length: number; allow: boolean } = { length: -1, allow: true };
  for (const [, verb = "", rule = ""] of robots.matchAll(/^(Allow|Disallow): (.*)$/gm)) {
    const anchored = rule.endsWith("$");
    const prefix = anchored ? rule.slice(0, -1) : rule;
    const matches = anchored ? path === prefix : path.startsWith(prefix);
    const allow = verb === "Allow";
    if (
      matches &&
      (prefix.length > best.length || (prefix.length === best.length && allow && !best.allow))
    )
      best = { length: prefix.length, allow };
  }
  return best.allow;
}

describe("robots.txt", () => {
  const robots = robotsText(ORIGINS[0]);

  it("lets crawlers read the docs, their twins, llms.txt, llms-full.txt and the landing page", () => {
    expect(robots).toMatch(/^User-agent: \*$/m);
    for (const path of [
      "/",
      "/docs",
      "/docs/",
      "/docs/quickstart",
      "/docs/quickstart.md",
      "/docs/decisions/0024-license",
      "/docs/README.md",
      "/llms.txt",
      "/llms-full.txt",
      "/sitemap.xml",
    ])
      expect([path, allowedBy(robots, path)]).toEqual([path, true]);
  });

  it("lets them fetch the social preview the pages advertise", () => {
    const image = named(headOf(ORIGINS[0], "/docs/quickstart"), "property", "og:image");
    const path = new URL(String(image)).pathname;
    expect([path, allowedBy(robots, path)]).toEqual([path, true]);
    expect(allowedBy(robots, `${path}x`)).toBe(false);
  });

  it("keeps them out of every other path: repositories, accounts, settings, the API and MCP", () => {
    for (const path of [
      "/ada",
      "/ada/atlas",
      "/ada/atlas/llms.txt",
      "/ada/atlas/pull/1",
      "/docsx/atlas",
      "/docs.data",
      "/settings/tokens",
      "/settings/agents/connect",
      "/notifications",
      "/search?q=a",
      "/api/v3/user",
      "/v0/admin/bootstrap",
      "/mcp",
      "/auth/sign-in",
      "/oauth/token",
      "/.well-known/oauth-protected-resource",
    ])
      expect([path, allowedBy(robots, path)]).toEqual([path, false]);
  });

  it("names the sitemap at the request's origin", () => {
    for (const origin of ORIGINS)
      expect(robotsText(origin)).toMatch(new RegExp(`^Sitemap: ${origin}/sitemap\\.xml$`, "m"));
  });
});

describe("sitemap.xml", () => {
  it("lists every docs page at the request's origin, and nothing else", () => {
    for (const origin of ORIGINS) {
      const xml = sitemapXml(origin);
      expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n')).toBe(true);
      expect(xml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
      const locs = [...xml.matchAll(/<loc>([^<]*)<\/loc>/g)].map((m) => m[1]);
      expect(locs.toSorted()).toEqual(
        docs.pages.map((p) => `${origin}${pageUrl(p.page)}`).toSorted(),
      );
      expect(xml.match(/<url>/g)).toHaveLength(docs.pages.length);
    }
  });

  it("escapes what XML would not carry as is", () => {
    expect(sitemapXml("http://a.test/?x=1&y=<2>")).not.toMatch(/&(?!#\d+;)|<2>/);
  });
});

describe("robots.txt and sitemap.xml at the web origin", () => {
  const noApi = {
    API: {
      fetch: async () => {
        throw new Error("robots.txt and sitemap.xml must not reach fyrden-api");
      },
    },
  } as unknown as Env;
  const fetchWeb = (request: Request) =>
    worker.fetch(request as Parameters<typeof worker.fetch>[0], noApi, {} as ExecutionContext);

  it("answer GET and HEAD with their types, cacheable until the next deploy", async () => {
    for (const [path, type] of [
      ["/robots.txt", "text/plain; charset=utf-8"],
      ["/sitemap.xml", "application/xml; charset=utf-8"],
    ] as const) {
      const res = await fetchWeb(new Request(`${ORIGINS[0]}${path}`));
      expect([path, res.status, res.headers.get("Content-Type")]).toEqual([path, 200, type]);
      expect(res.headers.get("Cache-Control")).toBe("public, max-age=300");
      expect(await res.text()).toContain(ORIGINS[0]);
      const head = docsAnswer(new Request(`${ORIGINS[0]}${path}`, { method: "HEAD" }));
      expect([head?.status, head?.body]).toEqual([200, null]);
      expect(docsAnswer(new Request(`${ORIGINS[0]}${path}`, { method: "POST" }))).toBeUndefined();
    }
  });
});
