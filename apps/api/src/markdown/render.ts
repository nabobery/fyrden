import { routablePath } from "@fyrden/api-contract/markdown-twins";

export const LLMS_TXT_MAX_BYTES = 128 * 1024;
export const TWIN_MAX_BYTES = 256 * 1024;
export const TWIN_README_MAX_BYTES = 64 * 1024;
/** The conversation comments an issue's or pull request's twin shows: the oldest, one page. */
export const TWIN_COMMENTS = 100;
/** The root directory entries a repository's twin and `llms.txt` list: the first, one page. */
export const TWIN_ROOT_ENTRIES = 1000;

const utf8 = new TextEncoder();

// biome-ignore lint/suspicious/noControlCharactersInRegex: line breaks and other controls in a name are flattened.
const CONTROLS = /[\u0000-\u001f\u007f]+/g;

/** `text` as inline Markdown text: one line, and no character starting a link, code, emphasis or markup. */
export const inline = (text: string) =>
  text.replace(CONTROLS, " ").replace(/[\\`*_[\]<>#|~&]/g, (ch) => `\\${ch}`);

/** `text` as a code span (CommonMark 6.1): fenced by more backticks than any run it holds. */
export function codeSpan(text: string): string {
  const flat = text.replace(CONTROLS, " ");
  const longest = Math.max(0, ...(flat.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const spaced = flat.startsWith(" ") && flat.endsWith(" ") && flat.trim() !== "";
  const pad = flat.startsWith("`") || flat.endsWith("`") || longest > 0 || spaced ? " " : "";
  return `${fence}${pad}${flat}${pad}${fence}`;
}

/** A path as URL path segments, each percent-encoded (parentheses too, which end a link). */
export const urlPath = (path: string) =>
  path
    .split("/")
    .map((segment) =>
      encodeURIComponent(segment).replace(
        /[!'()*]/g,
        (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
      ),
    )
    .join("/");

/**
 * `text` cut to at most `max` UTF-8 bytes, on a character boundary, ending
 * with a marker saying so (within `max`); `text` itself when it fits.
 */
export function capBytes(text: string, max: number): string {
  const bytes = utf8.encode(text);
  if (bytes.length <= max) return text;
  const full = `\n\n[Truncated: this document is capped at ${max} bytes.]\n`;
  const marker = utf8.encode(full).length < max ? full : "";
  let keep = max - utf8.encode(marker).length;
  while (keep > 0 && ((bytes[keep] ?? 0) & 0xc0) === 0x80) keep--;
  return new TextDecoder().decode(bytes.subarray(0, keep)) + marker;
}

export interface RepoSummary {
  readonly full_name: string;
  readonly owner: string;
  readonly name: string;
  readonly description: string | null;
  readonly default_branch: string;
  readonly visibility: string;
}

export interface RootEntry {
  readonly type: "file" | "dir" | "symlink" | "submodule";
  readonly path: string;
}

/** What a role holder's twin shows of the default branch, read at one commit. */
export interface Pinned {
  readonly sha: string;
  readonly entries: readonly RootEntry[];
  /** More root entries than `entries` holds. */
  readonly more: boolean;
  /** `text` undefined: a README too large to read inline, named and linked at `sha`. */
  readonly readme?: { readonly path: string; readonly text: string | undefined };
}

export interface RepoView {
  readonly origin: string;
  readonly repo: RepoSummary;
  /** Absent for a reader only by the repository's being public, and for an empty one. */
  readonly pinned?: Pinned;
}

const repoPath = (origin: string, repo: Pick<RepoSummary, "owner" | "name">) =>
  `${origin}/${repo.owner}/${repo.name}`;

/** A repository's page URL, which React Router reads as the page even for a name ending `.data`. */
export const repoPage = (origin: string, repo: Pick<RepoSummary, "owner" | "name">) =>
  routablePath(repoPath(origin, repo));

const entryName = (entry: RootEntry) => (entry.type === "dir" ? `${entry.path}/` : entry.path);

function heading(view: RepoView): string[] {
  const { repo } = view;
  return [
    `# ${inline(repo.full_name)}`,
    "",
    ...(repo.description ? [`> ${inline(repo.description)}`, ""] : []),
  ];
}

function facts(view: RepoView): string[] {
  const { repo, pinned } = view;
  return [
    `- Visibility: ${repo.visibility}`,
    `- Default branch: ${codeSpan(repo.default_branch)}`,
    ...(pinned ? [`- Commit: \`${pinned.sha}\` (the default branch when this was read)`] : []),
    `- Page: ${repoPage(view.origin, repo)}`,
    "",
  ];
}

/** A file's page at the pinned commit. */
const blobLink = (view: RepoView, path: string) =>
  routablePath(`${repoPath(view.origin, view.repo)}/blob/${view.pinned?.sha}/${urlPath(path)}`);

export function repoMarkdown(view: RepoView): string {
  const { pinned } = view;
  const lines = [...heading(view), ...facts(view)];
  if (pinned) {
    lines.push(`## Files at \`${pinned.sha}\``, "");
    for (const entry of pinned.entries) lines.push(`- ${codeSpan(entryName(entry))}`);
    if (pinned.more) lines.push("- (more entries not shown)");
    lines.push("");
    if (pinned.readme)
      lines.push(
        `## ${inline(pinned.readme.path)}`,
        "",
        pinned.readme.text === undefined
          ? `[Truncated: this README is too large to include. Read it at ${blobLink(view, pinned.readme.path)}]`
          : capBytes(pinned.readme.text, TWIN_README_MAX_BYTES),
        "",
      );
  }
  return capBytes(lines.join("\n"), TWIN_MAX_BYTES);
}

/** A repository's `llms.txt` (https://llmstxt.org): what it is, and where to read it. */
export function llmsText(view: RepoView): string {
  const { origin, repo, pinned } = view;
  const base = repoPath(origin, repo);
  const lines = [
    ...heading(view),
    ...facts(view),
    "## Repository",
    "",
    `- [Overview](${repoPage(origin, repo)}?format=markdown): this repository as Markdown`,
    `- [Issues](${base}/issues): each one as Markdown at \`/issues/{number}.md\``,
    `- [Pull requests](${base}/pulls): each one as Markdown at \`/pull/{number}.md\``,
    `- [MCP server](${origin}/mcp): get_repo, get_file_contents and the rest as tools`,
    `- Clone: \`git clone ${base}.git\``,
    "",
  ];
  if (pinned) {
    lines.push(`## Files at \`${pinned.sha}\``, "");
    for (const entry of pinned.entries)
      lines.push(
        entry.type === "file"
          ? `- [${inline(entry.path)}](${blobLink(view, entry.path)})`
          : `- ${codeSpan(entryName(entry))}`,
      );
    if (pinned.more) lines.push("- (more entries not shown)");
    lines.push("");
  }
  return capBytes(lines.join("\n"), LLMS_TXT_MAX_BYTES);
}

export interface Actor {
  readonly login: string | null;
}

export interface Comment {
  readonly user: Actor;
  readonly body: string;
  readonly created_at: number;
}

export interface Conversation {
  readonly comments: readonly Comment[];
  /** More comments than `comments` holds. */
  readonly more: boolean;
}

const who = (actor: Actor) => (actor.login === null ? "(unknown)" : inline(actor.login));
const when = (ms: number) => new Date(ms).toISOString();

function conversation(thread: Conversation): string[] {
  const lines = ["## Comments", ""];
  if (thread.comments.length === 0) lines.push("None.", "");
  for (const comment of thread.comments)
    lines.push(`### ${who(comment.user)}, ${when(comment.created_at)}`, "", comment.body, "");
  if (thread.more) lines.push(`(Only the first ${TWIN_COMMENTS} comments are shown.)`, "");
  return lines;
}

export interface IssueView {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly body: string | null;
  readonly user: Actor;
  readonly created_at: number;
  readonly version: number;
  readonly pull_request?: unknown;
}

export function issueMarkdown(issue: IssueView, page: string, thread: Conversation): string {
  return capBytes(
    [
      `# ${inline(issue.title)} (#${issue.number})`,
      "",
      `- State: ${issue.state}`,
      `- Opened by ${who(issue.user)}, ${when(issue.created_at)}`,
      `- Version: ${issue.version} (an update's \`expected_version\`)`,
      `- Page: ${page}`,
      "",
      issue.body ?? "",
      "",
      ...conversation(thread),
    ].join("\n"),
    TWIN_MAX_BYTES,
  );
}

export interface PullView {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly merged: boolean;
  readonly draft: boolean;
  readonly body: string | null;
  readonly user: Actor;
  readonly created_at: number;
  readonly head: { readonly ref: string; readonly sha: string };
  readonly base: { readonly ref: string; readonly sha: string };
}

/** A pull request's Markdown twin, pinned to its head and base commits as last recorded. */
export function pullMarkdown(pull: PullView, page: string, thread: Conversation): string {
  return capBytes(
    [
      `# ${inline(pull.title)} (#${pull.number})`,
      "",
      `- State: ${pull.merged ? "merged" : pull.state}${pull.draft ? " (draft)" : ""}`,
      `- Opened by ${who(pull.user)}, ${when(pull.created_at)}`,
      `- Head: ${codeSpan(pull.head.ref)} at \`${pull.head.sha}\``,
      `- Base: ${codeSpan(pull.base.ref)} at \`${pull.base.sha}\``,
      `- Page: ${page}`,
      "",
      pull.body ?? "",
      "",
      ...conversation(thread),
    ].join("\n"),
    TWIN_MAX_BYTES,
  );
}
