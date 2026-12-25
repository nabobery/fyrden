// Needs `pnpm --filter @fyrden/web build` first (turbo does it).
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accessible, see, startWebStack, type WebStack } from "./web-stack.js";

const SITE = resolve(import.meta.dirname, "../../../docs/site");

let stack: WebStack;

beforeAll(async () => {
  stack = await startWebStack("ada", { signIn: false });
}, 180_000);

afterAll(async () => {
  await stack?.stop();
});

const at = (path: string, headers: Record<string, string> = {}) =>
  fetch(`${stack.origin}${path}`, { headers, redirect: "manual" });

describe("the documentation at the web origin", () => {
  it("draws the index and a page without scripts, its links going to the pages", async () => {
    const { page, close } = await stack.open({ javaScriptEnabled: false });
    try {
      const index = await page.goto(`${stack.origin}/docs`);
      expect(index?.status()).toBe(200);
      expect(index?.headers().link).toBe(
        `<${stack.origin}/docs/README.md>; rel="alternate"; type="text/markdown"`,
      );
      await see(page).toHaveTitle("Docs · Fyrden");
      await page.locator("article").getByRole("link", { name: "Quickstart", exact: true }).click();
      await see(page).toHaveURL(`${stack.origin}/docs/quickstart`);
      await see(page.getByRole("heading", { level: 1, name: "Quickstart" })).toBeVisible();
      await see(
        page.getByRole("navigation", { name: "Documentation" }).getByRole("link", {
          name: "Quickstart",
        }),
      ).toHaveAttribute("aria-current", "page");
      const hrefs = await page
        .locator("article a[href]")
        .evaluateAll((links) => links.map((a) => a.getAttribute("href") ?? ""));
      expect(hrefs.filter((href) => href.endsWith(".md") && !href.startsWith("http"))).toEqual([]);
      expect(hrefs).toContain("/docs/git-access");
    } finally {
      await close();
    }
  });

  it("has no WCAG 2.2 AA violation axe finds on the index or a page", async () => {
    const { page, close } = await stack.open();
    try {
      for (const path of ["/docs", "/docs/repositories", "/docs/decisions"]) {
        await page.goto(`${stack.origin}${path}`);
        await page.locator("html[data-hydrated]").waitFor({ state: "attached" });
        await accessible(page, path);
      }
    } finally {
      await close();
    }
  });

  it("serves each page's twin and llms.txt, cacheable until the next deploy", async () => {
    const twin = await at("/docs/quickstart.md");
    expect(twin.status).toBe(200);
    expect(twin.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
    expect(twin.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(await twin.text()).toBe(await readFile(resolve(SITE, "quickstart.md"), "utf8"));
    const negotiated = await at("/docs/quickstart", { Accept: "text/markdown" });
    expect(negotiated.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
    const llms = await at("/llms.txt");
    expect(llms.status).toBe(200);
    const text = await llms.text();
    expect(text).toContain(`(${stack.origin}/docs/quickstart.md)`);
    expect(text).toContain(`(${stack.origin}/docs/decisions/0024-license.md)`);
  });

  it("gives each page a head for search and link previews, its image served at this origin", async () => {
    const html = await (await at("/docs/quickstart")).text();
    const content = (attribute: string) =>
      new RegExp(`<meta ${attribute} content="([^"]*)"`).exec(html)?.[1];
    expect(html).toContain(`<link rel="canonical" href="${stack.origin}/docs/quickstart"/>`);
    expect(html).toContain(
      `<link rel="alternate" type="text/markdown" href="${stack.origin}/docs/quickstart.md"/>`,
    );
    expect(content('name="description"')).toBeTruthy();
    expect(content('name="twitter:card"')).toBe("summary_large_image");
    const image = content('property="og:image"') ?? "";
    expect(image.startsWith(`${stack.origin}/`)).toBe(true);
    const served = await fetch(image);
    expect([served.status, served.headers.get("Content-Type")]).toEqual([200, "image/png"]);
    const ld = /<script type="application\/ld\+json">([^<]*)<\/script>/.exec(html)?.[1] ?? "{}";
    expect(JSON.parse(ld)).toMatchObject({ "@type": "TechArticle", headline: "Quickstart" });
    expect(html.match(/<h1[ >]/g)).toHaveLength(1);
  });

  it("serves robots.txt and a sitemap of the docs at this origin", async () => {
    const robots = await (await at("/robots.txt")).text();
    expect(robots).toContain(`Sitemap: ${stack.origin}/sitemap.xml`);
    const sitemap = await at("/sitemap.xml");
    expect(sitemap.headers.get("Content-Type")).toBe("application/xml; charset=utf-8");
    expect(await sitemap.text()).toContain(`<loc>${stack.origin}/docs/quickstart</loc>`);
  });

  it("answers 404 for a page or twin that is not in docs/site", async () => {
    for (const path of [
      "/docs/nope",
      "/docs/nope.md",
      "/docs/testing",
      "/docs/testing.md",
      "/docs/operations/limits",
      "/docs/decisions/ci-log-omissions.md",
      "/docs/ada/issues",
    ])
      expect([path, (await at(path)).status]).toEqual([path, 404]);
  });
});
