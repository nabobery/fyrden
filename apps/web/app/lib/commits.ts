import type {
  compareCommits,
  getCommit,
  listCommitFiles,
  listCompareFiles,
  Output,
} from "@fyrden/api-contract";
import { routablePath } from "@fyrden/api-contract/routable-path";
import { data } from "react-router";
import { pageUrl } from "./target.js";
import { withoutTrailingSlashes } from "./types.js";

export { routablePath };

export type Commit = Output<typeof getCommit>;
export type Comparison = Output<typeof compareCommits>;
export type CommitFilesPage = Output<typeof listCommitFiles>;
export type CompareFilesPage = Output<typeof listCompareFiles>;
export type ChangedFile = CommitFilesPage["files"][number];

export const FILES_PER_PAGE = 20;

/**
 * A commit as a page carries it to the browser: its git identities' names
 * and dates, never their emails, and its verification's outcome without
 * the signed payload (which holds them too).
 */
export interface ShownCommit {
  readonly sha: string;
  readonly parents: readonly { readonly sha: string }[];
  readonly commit: {
    readonly message: string;
    readonly author: { readonly name: string; readonly date: string };
    readonly committer: { readonly name: string; readonly date: string };
    readonly verification: Pick<Commit["commit"]["verification"], "verified" | "reason">;
  };
  /** Whether the author and the committer are one identity (emails too) at one moment. */
  readonly sameCommitter: boolean;
}

export function shownCommit(commit: Pick<Commit, "sha" | "parents" | "commit">): ShownCommit {
  const { author, committer, message, verification } = commit.commit;
  return {
    sha: commit.sha,
    parents: commit.parents.map((p) => ({ sha: p.sha })),
    commit: {
      message,
      author: { name: author.name, date: author.date },
      committer: { name: committer.name, date: committer.date },
      verification: { verified: verification.verified, reason: verification.reason },
    },
    sameCommitter:
      author.name === committer.name &&
      author.email === committer.email &&
      author.date === committer.date,
  };
}

export const shortSha = (sha: string): string => sha.slice(0, 7);

const repoPage = (owner: string, repo: string) =>
  `/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

export const commitPage = (owner: string, repo: string, sha: string): string =>
  `${repoPage(owner, repo)}/commit/${encodeURIComponent(sha)}`;

/** `base...head` with each side percent-encoded, as `repos.compare` reads it. */
export const basehead = (base: string, head: string): string =>
  `${encodeURIComponent(base)}...${encodeURIComponent(head)}`;

export function comparePage(owner: string, repo: string, base: string | null, head: string) {
  const spec = base === null ? encodeURIComponent(head) : basehead(base, head);
  return routablePath(`${repoPage(owner, repo)}/compare/${spec}`);
}

/** A ref as typed, without the ASCII spaces git never allows in one (others are kept). */
export function refText(value: FormDataEntryValue | null): string {
  return typeof value === "string" ? value.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, "") : "";
}

/**
 * The compare page a query's `base` and `head` name (as the compare picker
 * sends them); without a head, the bare compare page keeping its `base`.
 */
export function pickedComparePage(owner: string, repo: string, query: URLSearchParams): string {
  const head = refText(query.get("head"));
  const base = refText(query.get("base"));
  if (head !== "") return comparePage(owner, repo, base === "" ? null : base, head);
  const kept = base === "" ? "" : `?${new URLSearchParams({ base }).toString()}`;
  return `${repoPage(owner, repo)}/compare${kept}`;
}

/** A commit message's first line (trimmed) and the rest, without its outer blank lines. */
export function messageParts(message: string): { subject: string; body: string } {
  const cut = message.indexOf("\n");
  const subject = (cut === -1 ? message : message.slice(0, cut)).trim();
  const body = cut === -1 ? "" : message.slice(cut + 1).replace(/^(?:[ \t]*\r?\n)+/, "");
  return { subject, body: body.trimEnd() };
}

/**
 * The comparison a compare page names (`/:owner/:repo/compare/<base>...<head>`),
 * read from the request's own URL with each side decoded once, as `refAndPath`
 * reads a ref. `base` is null when the page names only a head. Null for the
 * bare compare page.
 */
export function compareSpecOf(request: Request): { base: string | null; head: string } | null {
  const raw = withoutTrailingSlashes(
    pageUrl(new URL(request.url)).pathname.split("/").slice(4).join("/"),
  );
  if (raw === "") return null;
  const at = raw.indexOf("...");
  try {
    if (at === -1) return { base: null, head: decodeURIComponent(raw) };
    const base = decodeURIComponent(raw.slice(0, at));
    const head = decodeURIComponent(raw.slice(at + 3));
    if (base === "" || head === "") throw data("Not found", { status: 404 });
    return { base, head };
  } catch (error) {
    if (error instanceof URIError) throw data("Not found", { status: 404 });
    throw error;
  }
}

export type DiffRow =
  | { readonly kind: "hunk"; readonly text: string }
  | { readonly kind: "note"; readonly text: string }
  | {
      readonly kind: "add" | "del" | "ctx";
      readonly old: number | null;
      readonly new: number | null;
      readonly text: string;
    };

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * A file's hunks (the API's `patch`, from its first `@@` line) as rows, numbered per side;
 * null, having read no further, when they are more than `limit` rows.
 */
export function diffRows(patch: string, limit = Number.POSITIVE_INFINITY): DiffRow[] | null {
  const rows: DiffRow[] = [];
  let oldLine = 0;
  let newLine = 0;
  for (let start = 0; start < patch.length; ) {
    if (rows.length >= limit) return null;
    const end = patch.indexOf("\n", start);
    const line = patch.slice(start, end === -1 ? patch.length : end);
    start = end === -1 ? patch.length : end + 1;
    const hunk = HUNK_HEADER.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      rows.push({ kind: "hunk", text: line });
    } else if (line.startsWith("+")) {
      rows.push({ kind: "add", old: null, new: newLine++, text: line.slice(1) });
    } else if (line.startsWith("-")) {
      rows.push({ kind: "del", old: oldLine++, new: null, text: line.slice(1) });
    } else if (line.startsWith(" ")) {
      rows.push({ kind: "ctx", old: oldLine++, new: newLine++, text: line.slice(1) });
    } else {
      rows.push({ kind: "note", text: line.replace(/^\\ ?/, "") });
    }
  }
  return rows;
}
