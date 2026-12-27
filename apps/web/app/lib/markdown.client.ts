import { markdownHtml } from "./markdown-html.js";
import type { MarkdownPlace } from "./markdown-place.js";
import { encodePath, withoutTrailingSlashes } from "./types.js";

/**
 * GitHub-flavored Markdown (a README, a comment) as HTML that is safe to
 * put in a page (`markdownHtml`), in the browser only (see
 * `components/markdown.tsx`). Mermaid diagrams stay as
 * `language-mermaid` code blocks, which the page renders on the client.
 * With `at`, links into the repository go to its files at the same ref
 * (as on GitHub: relative to the file, `/` its top) and images to their bytes.
 */
export function renderMarkdown(source: string, at?: MarkdownPlace): string {
  const html = markdownHtml(source);
  if (!at) return html;
  const body = at.rawImages === false ? replaceLocalImages(html) : html;
  // Raw HTML is escaped, so every `href="` and `src="` here is micromark's own.
  return body.replace(
    / (href|src)="([^"]*)"/g,
    (_, name: string, url: string) => ` ${name}="${local(url, at, name === "src")}"`,
  );
}

const isExternalOrEmpty = (url: string): boolean =>
  url === "" || url.startsWith("#") || url.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(url);

const IMG_TAG = /<img\b([^>]*?)\s*\/?>/g;
const ATTR = /\s(src|alt)="([^"]*)"/g;

function replaceLocalImages(html: string): string {
  return html.replace(IMG_TAG, (tag, attrs: string) => {
    let src: string | null = null;
    let alt = "";
    for (const match of attrs.matchAll(ATTR)) {
      if (match[1] === "src") src = match[2] ?? "";
      else if (match[1] === "alt") alt = match[2] ?? "";
    }
    if (src === null || isExternalOrEmpty(src)) return tag;
    return `<span class="markdown-image-placeholder muted">${alt ? `[Image: ${alt} — sign in to view]` : "[Image — sign in to view]"}</span>`;
  });
}

/** A link's or image's URL (as micromark wrote it: encoded, `&` escaped) in the repository. */
function local(url: string, at: MarkdownPlace, image: boolean): string {
  if (isExternalOrEmpty(url)) return url;
  const top = "https://repo.invalid/";
  const dir = at.dir ? `${top}${encodePath(at.dir)}/` : top;
  const raw = url.replaceAll("&amp;", "&");
  // `..` past the top stays at the top; a leading `/` keeps `a:b` a path, not a scheme.
  const target = new URL(raw, raw.startsWith("/") ? top : dir);
  const path = withoutTrailingSlashes(target.pathname);
  const view = image ? "raw" : target.pathname.endsWith("/") ? "tree" : "blob";
  return `${at.base}/${view}/${at.ref}${path}${target.search}${target.hash}`.replaceAll(
    "&",
    "&amp;",
  );
}
