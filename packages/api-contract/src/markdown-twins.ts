import { isReservedHandle, isValidHandle, REPO_NAME_PATTERN } from "@fyrden/domain";
import { routablePath } from "./routable-path.js";

export { routablePath };

export type MarkdownTwinKind = "repo" | "llms" | "issue" | "pull";

export interface MarkdownTwin {
  readonly kind: MarkdownTwinKind;
  readonly owner: string;
  readonly repo: string;
  /** An issue's or pull request's number. */
  readonly number?: string;
  /** `suffix`: `/issues/{n}.md` or `/pull/{n}.md`; `page`: the page's own URL, negotiated. */
  readonly form: "llms" | "suffix" | "page";
}

/** As the pages take an issue's or pull request's number (`pullNumber` in the web app). */
const NUMBER = /^[1-9][0-9]{0,15}$/;

/**
 * `type`'s weight in `accept`: the q of the most specific range matching it (RFC 9110 12.5.1),
 * a range with parameters matching only as `charset=utf-8`, quoted or not; 0 when none does.
 */
function isUtf8Charset(param: string): boolean {
  const eq = param.indexOf("=");
  if (eq < 0 || param.slice(0, eq).trim() !== "charset") return false;
  const value = param.slice(eq + 1).trim();
  const unquoted =
    value.length >= 2 && value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
  return unquoted === "utf-8";
}

function weight(accept: string, type: string): number {
  let best = -1;
  let q = 0;
  for (const range of accept.split(",")) {
    const [name = "", ...params] = range.split(";").map((part) => part.trim().toLowerCase());
    const at = params.findIndex((p) => p.startsWith("q="));
    const own = at < 0 ? params : params.slice(0, at);
    if (own.some((p) => !isUtf8Charset(p))) continue;
    const specificity =
      name === type
        ? 2 + own.length
        : name === `${type.split("/")[0]}/*`
          ? 1
          : name === "*/*"
            ? 0
            : -1;
    if (specificity <= best) continue;
    best = specificity;
    q = at < 0 ? 1 : Number(params[at]?.slice(2)) || 0;
  }
  return q;
}

/** Whether `Accept` asks for Markdown before HTML: a tie, or wildcards alone, is HTML. */
export const prefersMarkdown = (accept: string | null) => {
  if (accept === null) return false;
  const markdown = weight(accept, "text/markdown");
  return markdown > 0 && markdown > weight(accept, "text/html");
};

/** `path`'s segments decoded as React Router decodes them; undefined for a bad escape. */
function segments(path: string): string[] | undefined {
  try {
    return path
      .slice(1)
      .split("/")
      .map((segment) => decodeURIComponent(segment));
  } catch {
    return undefined;
  }
}

const isNumber = (text: string) => NUMBER.test(text) && Number.isSafeInteger(Number(text));

/** A repository's owner and name as its pages take them, else undefined. */
function repository(owner: string, repo: string): { owner: string; repo: string } | undefined {
  if (!isValidHandle(owner) || isReservedHandle(owner) || !REPO_NAME_PATTERN.test(repo))
    return undefined;
  return { owner, repo };
}

function withoutTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 1 && path[end - 1] === "/") end--;
  return path.slice(0, end);
}

/**
 * The page `path` is, as React Router matches the pages (segments decoded,
 * static ones in any case, trailing slashes ignored, a `.data` path its
 * data request): a repository's, an issue's or a pull request's, with names
 * and numbers those pages take. Undefined for any other path.
 */
export function twinnedPage(path: string): MarkdownTwin | undefined {
  if (path.endsWith(".data")) return undefined;
  const parts = segments(withoutTrailingSlashes(path));
  if (!parts) return undefined;
  const [owner = "", repo = "", section, number] = parts;
  const at = repository(owner, repo);
  if (!at) return undefined;
  if (parts.length === 2) return { kind: "repo", ...at, form: "page" };
  const kind = section?.toLowerCase();
  if (parts.length !== 4 || (kind !== "issues" && kind !== "pull") || !isNumber(number ?? ""))
    return undefined;
  return { kind: kind === "pull" ? "pull" : "issue", ...at, number: number ?? "", form: "page" };
}

/** `/{owner}/{repo}/llms.txt`, `/issues/{n}.md` or `/pull/{n}.md`, else undefined. */
function suffixed(path: string): MarkdownTwin | undefined {
  const parts = segments(path);
  if (!parts) return undefined;
  const [owner = "", repo = "", section, file] = parts;
  const at = repository(owner, repo);
  if (!at) return undefined;
  if (parts.length === 3 && section === "llms.txt") return { kind: "llms", ...at, form: "llms" };
  const kind = section?.toLowerCase();
  if (parts.length !== 4 || (kind !== "issues" && kind !== "pull")) return undefined;
  const number = file?.endsWith(".md") ? file.slice(0, -3) : "";
  if (!isNumber(number)) return undefined;
  return { kind: kind === "pull" ? "pull" : "issue", ...at, number, form: "suffix" };
}

/**
 * The Markdown twin a request asks for, at the public URL fyrden-web and
 * fyrden-api both answer it at: a repository's `llms.txt`; an issue's or
 * pull request's page with `.md` (only there, never a file's); a
 * repository's, issue's or pull request's page with `?format=markdown` or an
 * `Accept` preferring `text/markdown`, where its HTML page would be that
 * page. Undefined for anything else.
 */
export function markdownTwinOf(request: Request): MarkdownTwin | undefined {
  if (request.method !== "GET" && request.method !== "HEAD") return undefined;
  const url = new URL(request.url);
  const named = suffixed(url.pathname);
  if (named) return named;
  const page = twinnedPage(url.pathname);
  if (
    page &&
    (url.searchParams.get("format") === "markdown" ||
      prefersMarkdown(request.headers.get("Accept")))
  )
    return page;
  return undefined;
}

/** The HTML page a twin stands for, on `origin`. */
export function twinPage(origin: string, twin: Omit<MarkdownTwin, "form">): string {
  const base = `${origin}/${twin.owner}/${twin.repo}`;
  if (twin.kind === "repo" || twin.kind === "llms") return routablePath(base);
  return `${base}/${twin.kind === "pull" ? "pull" : "issues"}/${twin.number}`;
}
