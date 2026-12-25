import site from "virtual:fyrden-docs";
import { prefersMarkdown } from "@fyrden/api-contract/markdown-twins";
import { DOCS_PREFIX, type DocPage, pageUrl, twinUrl } from "./docs.js";

export { site as docs };

const bySource = new Map(site.pages.map((p) => [p.source, p]));
const byPage = new Map(site.pages.map((p) => [p.page, p]));

/** Twins and llms.txt change only with a deploy: kept a while by any cache, then checked. */
export const DOCS_CACHE = "public, max-age=300";

/** The page at `path` under `/docs/` (trailing slashes ignored), else undefined. */
export function docPageAt(path: string): DocPage | undefined {
  return byPage.get(path.replace(/\/+$/, ""));
}

function underDocs(pathname: string): string | undefined {
  if (pathname.slice(0, DOCS_PREFIX.length).toLowerCase() !== DOCS_PREFIX) return undefined;
  const rest = pathname.slice(DOCS_PREFIX.length);
  if (rest === "") return "";
  if (!rest.startsWith("/")) return undefined;
  try {
    return decodeURIComponent(rest.slice(1));
  } catch {
    return rest.slice(1);
  }
}

/** The twin of the page `pathname` is, for its HTML answer's `Link`. */
export function docsTwinOf(pathname: string): string | undefined {
  const path = underDocs(pathname);
  const page = path === undefined ? undefined : docPageAt(path);
  return page && twinUrl(page.source);
}

function plain(status: number, text: string): Response {
  return new Response(text, {
    status,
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

/** The root `llms.txt`: every page's twin, the README's list first (llmstxt.org's layout). */
export function llmsText(origin: string): string {
  const link = (title: string, source: string, summary?: string) =>
    `- [${title}](${origin}${twinUrl(source)})${summary ? `: ${summary}` : ""}`;
  const listed = new Set(["README.md", ...site.nav.map((n) => n.source)]);
  const index = bySource.get("README.md");
  const sections = new Map<string, DocPage[]>();
  for (const page of site.pages) {
    if (listed.has(page.source)) continue;
    const section = sectionOf(page.source);
    sections.set(section, [...(sections.get(section) ?? []), page]);
  }
  return [
    "# Fyrden",
    "",
    `> ${site.summary}`,
    "",
    `Each repository has its own at \`${origin}/{owner}/{repo}/llms.txt\`.`,
    "",
    "## Docs",
    "",
    ...(index ? [link(index.title, index.source)] : []),
    ...site.nav.map((n) => link(n.label, n.source, n.summary)),
    ...[...sections].flatMap(([section, pages]) => [
      "",
      `## ${bySource.get(`${section}README.md`)?.title ?? section}`,
      "",
      ...pages.map((p) => link(p.title, p.source)),
    ]),
    "",
  ].join("\n");
}

/**
 * The answer, before React Router, to a GET or HEAD for the root `llms.txt`,
 * a page's `.md` twin (404 for any path under `/docs/` ending `.md` that is
 * no published file), or a page asked for as Markdown (`?format=markdown`,
 * or an `Accept` preferring it). Undefined for anything else: the pages.
 */
export function docsAnswer(request: Request): Response | undefined {
  if (request.method !== "GET" && request.method !== "HEAD") return undefined;
  const url = new URL(request.url);
  if (url.pathname === "/llms.txt")
    return answer(
      request,
      llmsText(url.origin),
      { "Content-Type": "text/plain; charset=utf-8" },
      site.etag,
    );
  const path = underDocs(url.pathname);
  if (path === undefined) return undefined;
  if (path.endsWith(".md")) {
    const page = bySource.get(path);
    return page ? twin(request, page) : plain(404, "Not found.\n");
  }
  const page = docPageAt(path);
  const asked =
    url.searchParams.get("format") === "markdown" || prefersMarkdown(request.headers.get("Accept"));
  return page && asked ? twin(request, page) : undefined;
}
