import site from "virtual:fyrden-docs";
import { prefersMarkdown } from "@fyrden/api-contract/markdown-twins";
import socialPreview from "../../../../docs/assets/social-preview.png";
import { type DocPage, pageUrl, twinUrl } from "./docs.js";
import { withoutTrailingSlashes } from "./types.js";

export { site as docs };

const bySource = new Map(site.pages.map((p) => [p.source, p]));
const byPage = new Map(site.pages.map((p) => [p.page, p]));

export const DOCS_CACHE = "public, max-age=300";

/** The social preview the docs pages advertise, at `origin`; robots.txt lets crawlers fetch it. */
export const socialPreviewAt = (origin: string): URL => new URL(socialPreview, origin);

/** The page at `path` under `/docs/` (trailing slashes ignored), else undefined. */
export function docPageAt(path: string): DocPage | undefined {
  return byPage.get(withoutTrailingSlashes(path));
}

const decoded = (segment: string) => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

/**
 * The path under `/docs/` of `pathname`, its segments decoded and its first
 * `docs` in any case, as React Router matches it; "" for `/docs`. A segment
 * that decodes to a slash names no page, as React Router keeps it one segment.
 */
function underDocs(pathname: string): string | undefined {
  const [first = "", ...rest] = pathname.slice(1).split("/").map(decoded);
  if (first.toLowerCase() !== "docs") return undefined;
  return rest.some((segment) => segment.includes("/")) ? "\0/\0" : rest.join("/");
}

export function docsTwinOf(pathname: string): string | undefined {
  const path = underDocs(pathname);
  const page = path === undefined ? undefined : docPageAt(path);
  return page && twinUrl(page.source);
}

function notFound(request: Request): Response {
  return new Response(request.method === "HEAD" ? null : "Not found.\n", {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function answer(
  request: Request,
  body: string,
  headers: Record<string, string>,
  etag: string,
): Response {
  const all = {
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": DOCS_CACHE,
    Vary: "Accept",
    ETag: etag,
    ...headers,
  };
  const condition = request.headers.get("If-None-Match");
  const matches =
    condition !== null &&
    (condition.trim() === "*" ||
      condition.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag));
  if (matches) return new Response(null, { status: 304, headers: all });
  return new Response(request.method === "HEAD" ? null : body, { headers: all });
}

function twin(request: Request, page: DocPage): Response {
  const origin = new URL(request.url).origin;
  return answer(
    request,
    page.markdown,
    {
      "Content-Type": "text/markdown; charset=utf-8",
      Link: `<${origin}${pageUrl(page.page)}>; rel="alternate"; type="text/html"`,
    },
    page.etag,
  );
}

const sectionOf = (source: string) => source.slice(0, source.lastIndexOf("/") + 1);

function hashOf(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, "0");
  return `"${hex(h2)}${hex(h1)}"`;
}

/**
 * The pages in llms.txt's order: the index and the README's list under Docs, then each
 * directory's other pages under its README's title.
 */
function listedSections(): readonly {
  readonly heading: string;
  readonly pages: readonly DocPage[];
}[] {
  const listed = new Set(["README.md", ...site.nav.map((n) => n.source)]);
  const index = bySource.get("README.md");
  const navPages = site.nav.flatMap((n) => bySource.get(n.source) ?? []);
  const sections = new Map<string, DocPage[]>();
  for (const page of site.pages) {
    if (listed.has(page.source)) continue;
    const section = sectionOf(page.source);
    sections.set(section, [...(sections.get(section) ?? []), page]);
  }
  return [
    { heading: "Docs", pages: [...(index ? [index] : []), ...navPages] },
    ...[...sections].map(([section, pages]) => ({
      heading: bySource.get(`${section}README.md`)?.title ?? section,
      pages,
    })),
  ];
}

const preamble = (origin: string) => [
  "# Fyrden",
  "",
  `> ${site.summary}`,
  "",
  `Each repository has its own at \`${origin}/{owner}/{repo}/llms.txt\`. Every page in one file: ${origin}/llms-full.txt.`,
  "",
];

/** The root `llms.txt`: every page's twin, the README's list first (llmstxt.org's layout). */
export function llmsText(origin: string): string {
  const summaries = new Map(site.nav.map((n) => [n.source, n]));
  const link = (page: DocPage) => {
    const nav = summaries.get(page.source);
    const summary = nav?.summary;
    return `- [${nav?.label ?? page.title}](${origin}${twinUrl(page.source)})${summary ? `: ${summary}` : ""}`;
  };
  return [
    ...preamble(origin),
    ...listedSections().flatMap(({ heading, pages }, i) => [
      ...(i === 0 ? [] : [""]),
      `## ${heading}`,
      "",
      ...pages.map(link),
    ]),
    "",
  ].join("\n");
}

/** The root `llms-full.txt`: every page's Markdown in llms.txt's order, each after its twin's URL. */
export function llmsFullText(origin: string): string {
  const pages = listedSections().flatMap((section) => section.pages);
  return [
    ...preamble(origin),
    ...pages.flatMap((page) => [
      "---",
      "",
      `Source: ${origin}${twinUrl(page.source)}`,
      "",
      page.markdown.endsWith("\n") ? page.markdown : `${page.markdown}\n`,
    ]),
  ].join("\n");
}

/**
 * The root `robots.txt`: crawlers may read the landing page, the documentation, its twins,
 * `llms.txt`, `llms-full.txt`, the sitemap and the pages' social preview, and nothing else. Repositories, accounts, settings, the API and
 * MCP stay out, whatever a deployment makes public: its operator opens more if they choose.
 * `/docs$` and `/docs/` rather than `/docs`, which would also match an account named `docsx`.
 */
export function robotsText(origin: string): string {
  return [
    "User-agent: *",
    "Allow: /$",
    "Allow: /docs$",
    "Allow: /docs/",
    "Allow: /llms.txt$",
    "Allow: /llms-full.txt$",
    "Allow: /sitemap.xml$",
    `Allow: ${socialPreviewAt(origin).pathname}$`,
    "Disallow: /",
    "",
    `Sitemap: ${origin}/sitemap.xml`,
    "",
  ].join("\n");
}

const xmlEscaped = (text: string) => text.replace(/[&<>"']/g, (ch) => `&#${ch.codePointAt(0)};`);

/** The root `sitemap.xml`: every documentation page at `origin` (sitemaps.org's protocol). */
export function sitemapXml(origin: string): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...site.pages.map(
      (p) => `  <url><loc>${xmlEscaped(`${origin}${pageUrl(p.page)}`)}</loc></url>`,
    ),
    "</urlset>",
    "",
  ].join("\n");
}

const SITE_FILES: Record<string, { type: string; body: (origin: string) => string }> = {
  "/llms.txt": { type: "text/plain; charset=utf-8", body: llmsText },
  "/llms-full.txt": { type: "text/plain; charset=utf-8", body: llmsFullText },
  "/robots.txt": { type: "text/plain; charset=utf-8", body: robotsText },
  "/sitemap.xml": { type: "application/xml; charset=utf-8", body: sitemapXml },
};

/**
 * The answer, before React Router, under `/docs` and to
 * the root `llms.txt`, `llms-full.txt`, `robots.txt` and `sitemap.xml`: a GET or HEAD for a page's `.md` twin, the list or a
 * page asked for as Markdown (`?format=markdown`, or an `Accept` preferring
 * it); 404 for a `.md` that is no published file and for any deeper path
 * that is no page, which a repository's routes would otherwise take
 * (`docs` is a reserved handle). The Worker sends git's paths to fyrden-api first. Undefined for the pages and the rest of the site.
 */
export function docsAnswer(request: Request): Response | undefined {
  const read = request.method === "GET" || request.method === "HEAD";
  const url = new URL(request.url);
  const file = Object.hasOwn(SITE_FILES, url.pathname) ? SITE_FILES[url.pathname] : undefined;
  if (file) {
    if (!read) return undefined;
    const text = file.body(url.origin);
    return answer(request, text, { "Content-Type": file.type }, hashOf(text));
  }
  const raw = underDocs(url.pathname);
  if (raw === undefined) return undefined;
  if (raw.endsWith(".md")) {
    const page = read ? bySource.get(raw) : undefined;
    return page ? twin(request, page) : notFound(request);
  }
  const path = withoutTrailingSlashes(raw);
  const page = docPageAt(path);
  const dataPage = path.endsWith(".data")
    ? docPageAt(path.slice(0, path.endsWith("/_.data") ? -"/_.data".length : -".data".length))
    : undefined;
  if (!page && !dataPage && path.includes("/")) return notFound(request);
  const asked =
    url.searchParams.get("format") === "markdown" || prefersMarkdown(request.headers.get("Accept"));
  return page && read && asked ? twin(request, page) : undefined;
}
