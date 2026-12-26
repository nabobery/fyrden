/** A published page: one Markdown file of `docs/site`, rendered when the web Worker is built. */
export interface DocPage {
  /** The file's path inside `docs/site`, which is also its twin's path under `/docs/`. */
  readonly source: string;
  /** The page's path under `/docs/`: the source without `.md`, a README its directory. */
  readonly page: string;
  readonly title: string;
  /** The page's first paragraph as plain text, cut at a word to at most 160 characters. */
  readonly description: string;
  readonly markdown: string;
  readonly html: string;
  readonly etag: string;
}

export interface DocsNavEntry {
  readonly source: string;
  readonly label: string;
  readonly summary: string;
}

export interface DocsSite {
  readonly pages: readonly DocPage[];
  /** The pages `docs/site/README.md` lists, in its order. */
  readonly nav: readonly DocsNavEntry[];
  /** The README's first paragraph. */
  readonly summary: string;
}

export const DOCS_PREFIX = "/docs";

/** Where the documentation's source is published: links out of docs/site go there. */
export const DOCS_SOURCE_URL = "https://github.com/nabobery/fyrden";

export function pageOfSource(source: string): string {
  if (source === "README.md") return "";
  if (source.endsWith("/README.md")) return source.slice(0, -"/README.md".length);
  return source.slice(0, -".md".length);
}

export const pageUrl = (page: string) => (page === "" ? DOCS_PREFIX : `${DOCS_PREFIX}/${page}`);

export const twinUrl = (source: string) => `${DOCS_PREFIX}/${source}`;
