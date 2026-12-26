import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { dirname, join, posix, relative, resolve } from "node:path";
import type { Plugin } from "vite";
import {
  DOCS_SOURCE_URL,
  type DocPage,
  type DocsNavEntry,
  type DocsSite,
  pageOfSource,
  pageUrl,
} from "./app/lib/docs.js";
import { markdownHtml } from "./app/lib/markdown-html.js";

const REPOSITORY_ROOT = resolve(import.meta.dirname, "../..");
export const DOCS_ROOT = join(REPOSITORY_ROOT, "docs/site");

export { DOCS_SOURCE_URL };

const VIRTUAL_ID = "virtual:fyrden-docs";
const RESOLVED_ID = `\0${VIRTUAL_ID}`;

export interface DocSource {
  readonly path: string;
  readonly text: string;
}

const PUBLISHABLE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

async function refuseLinkedPath(root: string, within: string): Promise<void> {
  const below = relative(within, root);
  if (below.startsWith("..")) throw new Error(`${root} is not inside ${within}`);
  for (let at = root; at !== within && at !== dirname(at); at = dirname(at))
    if ((await lstat(at)).isSymbolicLink())
      throw new Error(`${at} is a symbolic link: only docs/site's own files publish`);
}

/**
 * Every Markdown file under `root`, by its path inside it. A symbolic link,
 * `root` itself or any directory between it and `within` included, is
 * refused, so nothing outside `root` is read through one; so is a name
 * other than letters, digits, `.`, `_` and `-`, which a URL carries as is.
 */
export async function readDocs(root: string, within = dirname(root)): Promise<DocSource[]> {
  await refuseLinkedPath(root, within);
  const sources: DocSource[] = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
      const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
      if (entry.isSymbolicLink())
        throw new Error(`docs/site/${path} is a symbolic link: only docs/site's own files publish`);
      if (!PUBLISHABLE_NAME.test(entry.name))
        throw new Error(`docs/site/${path}: a published name is letters, digits, ".", "_" and "-"`);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && entry.name.endsWith(".md"))
        sources.push({ path, text: await readFile(join(root, path), "utf8") });
    }
  }
  await walk("");
  return sources.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

const REPOSITORY = "https://repository.invalid";
const SITE_DIR = "/docs/site/";

function sourceUrl(pathname: string, hash: string): string {
  const view = pathname.endsWith("/") ? "tree" : "blob";
  const path = pathname.replace(/\/+$/, "");
  return `${DOCS_SOURCE_URL}/${view}/main${path}${hash}`;
}

function siteHref(href: string, from: string, sources: ReadonlySet<string>): string {
  if (
    href === "" ||
    href.startsWith("#") ||
    href.startsWith("//") ||
    /^[a-z][a-z0-9+.-]*:/i.test(href)
  )
    return href;
  const raw = href.replaceAll("&amp;", "&");
  const target = new URL(raw, `${REPOSITORY}${SITE_DIR}${from}`);
  if (target.pathname.startsWith(SITE_DIR)) {
    let source: string;
    try {
      source = decodeURIComponent(target.pathname.slice(SITE_DIR.length));
    } catch {
      source = "";
    }
    if (source === "" || source.endsWith("/")) source = `${source}README.md`;
    if (sources.has(source))
      return `${pageUrl(pageOfSource(source))}${target.search}${target.hash}`.replaceAll(
        "&",
        "&amp;",
      );
  }
  return sourceUrl(target.pathname, `${target.search}${target.hash}`).replaceAll("&", "&amp;");
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"' };

function textOf(html: string): string {
  let text = "";
  let inTag = false;
  for (const ch of html) {
    if (ch === "<") inTag = true;
    else if (ch === ">") inTag = false;
    else if (!inTag) text += ch;
  }
  return text;
}

function slugOf(inner: string): string {
  const text = textOf(inner)
    .replace(/&(?:amp|lt|gt|quot);/g, (e) => ENTITIES[e] ?? e)
    .replace(/&#x?[0-9a-f]+;/gi, "");
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");
}

/**
 * `source` (the file at `from` in `docs/site`) as a page's HTML, rendered as
 * user Markdown is (`markdownHtml`), with links rewritten (`siteHref`),
 * GitHub's heading anchors, and its code blocks and tables regions the
 * keyboard can scroll without scripts.
 */
export function renderDoc(source: string, from: string, sources: ReadonlySet<string>): string {
  const used = new Map<string, number>();
  const emitted = new Set<string>();
  let blocks = 0;
  let tables = 0;
  // Raw HTML is escaped, so every tag and `href="` here is micromark's own.
  return markdownHtml(source)
    .replace(/ href="([^"]*)"/g, (_, href: string) => ` href="${siteHref(href, from, sources)}"`)
    .replace(/<h([1-6])>([\s\S]*?)<\/h\1>/g, (_, level: string, inner: string) => {
      const base = slugOf(inner);
      let seen = used.get(base) ?? 0;
      let id = seen === 0 ? base : `${base}-${seen}`;
      while (emitted.has(id)) id = `${base}-${++seen}`;
      used.set(base, seen + 1);
      emitted.add(id);
      return `<h${level} id="${id}">${inner}</h${level}>`;
    })
    .replace(/<pre>/g, () => `<pre tabindex="0" role="region" aria-label="Code block ${++blocks}">`)
    .replace(
      /<div class="table-scroll">/g,
      () => `<div class="table-scroll" tabindex="0" role="region" aria-label="Table ${++tables}">`,
    );
}

const DESCRIPTION_MAX = 160;

/**
 * The first paragraph with text of a rendered page, as plain text cut at a word to
 * `DESCRIPTION_MAX` characters. micromark leaves only the four named entities in text.
 */
function descriptionOf(html: string): string {
  const text =
    [...html.matchAll(/<p>([\s\S]*?)<\/p>/g)]
      .map(([, inner = ""]) =>
        textOf(inner)
          .replace(/&(?:amp|lt|gt|quot);/g, (e) => ENTITIES[e] ?? e)
          .replace(/\s+/g, " ")
          .trim(),
      )
      .find((t) => t !== "") ?? "";
  const chars = Array.from(text);
  if (chars.length <= DESCRIPTION_MAX) return text;
  const cut = chars.slice(0, DESCRIPTION_MAX - 1).join("");
  const space = cut.lastIndexOf(" ");
  return `${(space > 0 ? cut.slice(0, space) : cut).replace(/[\s,.;:]+$/, "")}…`;
}

const etagOf = (text: string) =>
  `"${createHash("sha256").update(text).digest("hex").slice(0, 16)}"`;

const LISTED = /^\d+\. \[([^\]]+)\]\(([^)\s]+)\): (.+)$/gm;

function navOf(readme: string, sources: ReadonlySet<string>): DocsNavEntry[] {
  return [...readme.matchAll(LISTED)].map(([, label = "", href = "", summary = ""]) => {
    const source = posix.normalize(href);
    if (!sources.has(source))
      throw new Error(`docs/site/README.md lists ${href}, which is no page`);
    return { source, label, summary };
  });
}

export function buildSite(sources: readonly DocSource[]): DocsSite {
  const paths = new Set(sources.map((s) => s.path));
  const readme = sources.find((s) => s.path === "README.md");
  if (!readme) throw new Error("docs/site/README.md is missing: it lists the pages");
  const nav = navOf(readme.text, paths);
  const listed = new Set(nav.map((n) => n.source));
  const pages: DocPage[] = [];
  const byPage = new Set<string>();
  for (const { path, text } of sources) {
    if (path !== "README.md" && !path.includes("/") && !listed.has(path))
      throw new Error(`docs/site/${path} is not listed in docs/site/README.md`);
    const title = /^# (.+)$/m.exec(text)?.[1]?.trim();
    if (!title) throw new Error(`docs/site/${path} has no level-one heading`);
    const page = pageOfSource(path);
    if (page.endsWith(".md"))
      throw new Error(`docs/site/${path}: /docs/${page} would be read as a twin, not its page`);
    if (/(^|\/)_$|\.data$/.test(page))
      throw new Error(`docs/site/${path}: React Router reads /docs/${page} as a data request`);
    if (byPage.has(page)) throw new Error(`docs/site/${path} is a second page at /docs/${page}`);
    byPage.add(page);
    const html = renderDoc(text, path, paths);
    pages.push({
      source: path,
      page,
      title,
      description: descriptionOf(html),
      markdown: text,
      html,
      etag: etagOf(text),
    });
  }
  const summary = /^# .+\n+([^\n#][^\n]*)/m.exec(readme.text)?.[1]?.trim() ?? "";
  return { pages, nav, summary };
}

/** `virtual:fyrden-docs`: the site built from `root` (only its files), bundled with the Worker. */
export function docsSite(root = DOCS_ROOT): Plugin {
  return {
    name: "fyrden-docs",
    resolveId: (id) => (id === VIRTUAL_ID ? RESOLVED_ID : undefined),
    async load(id) {
      if (id !== RESOLVED_ID) return undefined;
      const sources = await readDocs(root, REPOSITORY_ROOT);
      for (const { path } of sources) this.addWatchFile(join(root, path));
      return `export default ${JSON.stringify(buildSite(sources))};`;
    },
  };
}
