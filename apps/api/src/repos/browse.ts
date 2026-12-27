import type {
  compareCommits,
  getArchive,
  getBlame,
  getBranch,
  getCodeOwnersErrors,
  getCommit,
  getContents,
  getReadme,
  getRootContents,
  getTree,
  Input,
  listBranches,
  listCommitFiles,
  listCommits,
  listCompareFiles,
  listPaths,
  listTags,
  Output,
} from "@fyrden/api-contract";
import type { Browsed } from "../do/repo/browse.js";
import {
  type ContentsView,
  type DirCursor,
  MAX_TREE_CURSOR_PATH_BYTES,
  type TreeListing,
  type TreePosition,
} from "../do/repo/contents.js";
import type { PathCursor } from "../do/repo/path-lists.js";
import type { DiffFilesCursor, PullFileView } from "../do/repo/pull-files.js";
import { repoFor, repoForRole } from "../git/chunked/operations.js";
import {
  decodeBytesCursor,
  decodeCursor,
  encodeBytesCursor,
  encodeCursor,
  invalidCursor,
} from "../ops/cursor.js";
import { type OpContext, OperationError } from "../ops/execute.js";
import { resolveOne, resolveVerification } from "../signing/verification.js";

/*
 * Branches, tags, commits and comparisons, answered by the repository's
 * object from its own verified commits. Reading needs `contents:read`.
 */

function value<T>(result: Browsed<T>): T {
  if (!result.ok) throw new OperationError(result.status, result.code, result.error);
  return result.value;
}

async function repoStub(ctx: OpContext, owner: string, repo: string) {
  const entry = await repoFor(ctx, owner, repo, "contents:read");
  return ctx.env.REPO.getByName(entry.id);
}

/** Any name a ref listing could have returned. */
const anyName = (name: string) => name.length > 0 && name.length <= 1024;

export async function listBranchesOperation(
  ctx: OpContext,
  input: Input<typeof listBranches>,
): Promise<Output<typeof listBranches>> {
  const stub = await repoStub(ctx, input.owner, input.repo);
  const after = decodeCursor(input.cursor, anyName);
  ctx.metrics.count("do.request", { class: "RepoDO", method: "browseBranches" });
  const rows = await stub.browseBranches(after, input.per_page + 1);
  const page = rows.slice(0, input.per_page);
  const last = page.at(-1);
  let protection: boolean[] | undefined;
  if (page.some((b) => typeof (b as { protected?: unknown }).protected !== "boolean")) {
    ctx.metrics.count("do.request", { class: "RepoDO", method: "protectedBranches" });
    protection = await stub.protectedBranches(page.map((b) => b.name));
  }
  return {
    branches: page.map((b, i) => ({
      ...b,
      protected: protection ? (protection[i] ?? false) : b.protected,
    })),
    next_cursor: rows.length > input.per_page && last ? encodeCursor(last.name) : null,
  };
}

export async function getBranchOperation(
  ctx: OpContext,
  input: Input<typeof getBranch>,
): Promise<Output<typeof getBranch>> {
  const stub = await repoStub(ctx, input.owner, input.repo);
  ctx.metrics.count("do.request", { class: "RepoDO", method: "browseBranch" });
  const branch = value(await stub.browseBranch(input.branch));
  ctx.metrics.count("do.request", { class: "RepoDO", method: "browseCommit" });
  const commit = value(await stub.browseCommit(branch.commit.sha));
  let isProtected: boolean;
  if (typeof (branch as { protected?: unknown }).protected === "boolean") {
    isProtected = branch.protected;
  } else {
    ctx.metrics.count("do.request", { class: "RepoDO", method: "protectedBranches" });
    isProtected = (await stub.protectedBranches([branch.name]))[0] ?? false;
  }
  return {
    name: branch.name,
    commit: await resolveOne(ctx, commit),
    protected: isProtected,
  };
}

export async function listTagsOperation(
  ctx: OpContext,
  input: Input<typeof listTags>,
): Promise<Output<typeof listTags>> {
  const stub = await repoStub(ctx, input.owner, input.repo);
  const after = decodeCursor(input.cursor, anyName);
  ctx.metrics.count("do.request", { class: "RepoDO", method: "browseTags" });
  // A page can be short (tags of other objects are left out) and still have a next one.
  const { tags, next } = value(await stub.browseTags(after, input.per_page));
  return { tags, next_cursor: next === null ? null : encodeCursor(next) };
}

const OID_BYTES = 20;

/** A log cursor: the next page's start commits, 20 bytes each. */
function encodeLogCursor(next: readonly string[]): string | null {
  if (next.length === 0) return null;
  return encodeBytesCursor(
    Uint8Array.from(next.join("").match(/../g) ?? [], (b) => Number.parseInt(b, 16)),
  );
}

/** Most commits a log cursor carries (the repository's object checks it again). */
const MAX_LOG_CURSOR_OIDS = 256;

function decodeLogCursor(cursor: string): string[] {
  const bytes = decodeBytesCursor(cursor);
  if (
    !bytes ||
    bytes.length === 0 ||
    bytes.length % OID_BYTES !== 0 ||
    bytes.length / OID_BYTES > MAX_LOG_CURSOR_OIDS
  )
    throw invalidCursor();
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return hex.match(/.{40}/g) ?? [];
}

export async function listCommitsOperation(
  ctx: OpContext,
  input: Input<typeof listCommits>,
): Promise<Output<typeof listCommits>> {
  const stub = await repoStub(ctx, input.owner, input.repo);
  ctx.metrics.count("do.request", { class: "RepoDO", method: "browseLog" });
  const log = value(
    await stub.browseLog({
      ...(input.cursor !== undefined
        ? { cursor: decodeLogCursor(input.cursor) }
        : input.sha !== undefined && { ref: input.sha }),
      ...(input.path !== undefined && { path: input.path }),
      limit: input.per_page,
    }),
  );
  return {
    commits: await resolveVerification(ctx, log.commits),
    next_cursor: encodeLogCursor(log.next),
  };
}

export async function getCommitOperation(
  ctx: OpContext,
  input: Input<typeof getCommit>,
): Promise<Output<typeof getCommit>> {
  const stub = await repoStub(ctx, input.owner, input.repo);
  ctx.metrics.count("do.request", { class: "RepoDO", method: "browseCommit" });
  return resolveOne(ctx, value(await stub.browseCommit(input.ref)));
}

/**
 * The `repos.blame.get` operation. The repository object answers in the wire's
 * shape; its refusals are thrown here directly, since `value` would drop the
 * wait a `blame_busy` carries.
 */
export async function getBlameOperation(
  ctx: OpContext,
  input: Input<typeof getBlame>,
): Promise<Output<typeof getBlame>> {
  const stub = await repoStub(ctx, input.owner, input.repo);
  ctx.metrics.count("do.request", { class: "RepoDO", method: "blame" });
  const result = await stub.blame({
    path: input.path,
    perPage: input.per_page,
    ...(input.ref !== undefined && { ref: input.ref }),
    ...(input.continuation !== undefined && { continuation: input.continuation }),
    ...(input.line_start !== undefined && { lineStart: input.line_start }),
    ...(input.line_end !== undefined && { lineEnd: input.line_end }),
  });
  if (result === null) throw new OperationError(404, "repo_not_found", "Repository not found.");
  if (!result.ok) {
    const { status, code, message, retryAfter } = result.failure;
    throw new OperationError(status, code, message, undefined, undefined, retryAfter);
  }
  return result.value;
}

function splitBasehead(basehead: string): [string, string] {
  const at = basehead.indexOf("...");
  if (at <= 0 || at + 3 >= basehead.length)
    throw new OperationError(422, "invalid_basehead", "Compare `base...head`.");
  return [basehead.slice(0, at), basehead.slice(at + 3)];
}

export async function compareCommitsOperation(
  ctx: OpContext,
  input: Input<typeof compareCommits>,
): Promise<Output<typeof compareCommits>> {
  const stub = await repoStub(ctx, input.owner, input.repo);
  const [base, head] = splitBasehead(input.basehead);
  ctx.metrics.count("do.request", { class: "RepoDO", method: "browseCompare" });
  const compared = value(await stub.browseCompare(base, head));
  return {
    status: compared.status,
    ahead_by: compared.aheadBy,
    behind_by: compared.behindBy,
    total_commits: compared.aheadBy,
    base_commit: await resolveOne(ctx, compared.baseCommit),
    merge_base_commit: await resolveOne(ctx, compared.mergeBaseCommit),
    commits: await resolveVerification(ctx, compared.commits),
  };
}

export function changedFile(f: PullFileView): Output<typeof listCommitFiles>["files"][number] {
  return {
    sha: f.sha,
    filename: f.filename,
    ...(f.previousFilename !== null && { previous_filename: f.previousFilename }),
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
    changes: f.additions + f.deletions,
    ...(f.patch !== null && { patch: f.patch }),
    ...(f.patchOmitted !== null && { patch_omitted: f.patchOmitted }),
    ...(f.approximate && { approximate: true }),
  };
}

const COMMIT_FILES_CURSOR = /^c ([0-9a-f]{40}) ([1-9][0-9]{0,5})$/;
const COMPARE_FILES_CURSOR = /^m ([0-9a-f]{40}) ([0-9a-f]{40}) ([1-9][0-9]{0,5})$/;

function decodeFilesCursor(cursor: string | undefined, shape: RegExp): DiffFilesCursor | null {
  if (cursor === undefined) return null;
  const [, ...parts] = shape.exec(decodeCursor(cursor, (text) => shape.test(text))) ?? [];
  return { commits: parts.slice(0, -1), start: Number(parts.at(-1)) };
}

const encodeFilesCursor = (kind: "c" | "m", commits: readonly string[], next: number | null) =>
  next === null ? null : encodeCursor(`${kind} ${commits.join(" ")} ${next}`);

export async function listCommitFilesOperation(
  ctx: OpContext,
  input: Input<typeof listCommitFiles>,
): Promise<Output<typeof listCommitFiles>> {
  const stub = await repoStub(ctx, input.owner, input.repo);
  const from = decodeFilesCursor(input.cursor, COMMIT_FILES_CURSOR);
  ctx.metrics.count("do.request", { class: "RepoDO", method: "listCommitFiles" });
  const page = value(await stub.listCommitFiles(input.ref, from, input.per_page));
  return {
    base_sha: page.base,
    head_sha: page.head,
    files: page.files.map(changedFile),
    truncated: page.truncated,
    next_cursor: encodeFilesCursor("c", [page.head], page.next),
  };
}

export async function listCompareFilesOperation(
  ctx: OpContext,
  input: Input<typeof listCompareFiles>,
): Promise<Output<typeof listCompareFiles>> {
  const stub = await repoStub(ctx, input.owner, input.repo);
  const [base, head] = splitBasehead(input.basehead);
  const from = decodeFilesCursor(input.cursor, COMPARE_FILES_CURSOR);
  ctx.metrics.count("do.request", { class: "RepoDO", method: "listCompareFiles" });
  const page = value(await stub.listCompareFiles(base, head, from, input.per_page));
  return {
    base_sha: page.base,
    merge_base_sha: page.mergeBase,
    head_sha: page.head,
    files: page.files.map(changedFile),
    truncated: page.truncated,
    next_cursor: encodeFilesCursor("m", [page.base, page.head], page.next),
  };
}

/** A directory page cursor: the directory's tree id (20 bytes), then the entry's position (4). */
function decodeDirCursor(cursor: string | undefined): DirCursor | undefined {
  if (cursor === undefined) return undefined;
  const bytes = decodeBytesCursor(cursor);
  if (!bytes || bytes.length !== OID_BYTES + 4) throw invalidCursor();
  const tree = Array.from(bytes.subarray(0, OID_BYTES), (b) => b.toString(16).padStart(2, "0"));
  const index = new DataView(bytes.buffer, bytes.byteOffset + OID_BYTES, 4).getUint32(0);
  return { tree: tree.join(""), index };
}

function encodeDirCursor(cursor: DirCursor | null): string | null {
  if (cursor === null) return null;
  const bytes = new Uint8Array(OID_BYTES + 4);
  bytes.set(Uint8Array.from(cursor.tree.match(/../g) ?? [], (b) => Number.parseInt(b, 16)));
  new DataView(bytes.buffer).setUint32(OID_BYTES, cursor.index);
  return encodeBytesCursor(bytes);
}

/** The URL of a file's raw bytes at one commit (the raw route, outside the registry). */
function rawUrl(ctx: OpContext, owner: string, repo: string, path: string, commit: string): string {
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  const url = new URL(`/api/repos/${owner}/${repo}/raw/${encoded}`, ctx.requestOrigin);
  url.searchParams.set("ref", commit);
  return url.href;
}

function contentsOutput(
  ctx: OpContext,
  input: { readonly owner: string; readonly repo: string },
  { commit, view }: { commit: string; view: ContentsView },
): Output<typeof getContents> {
  switch (view.type) {
    case "dir":
      return {
        type: "dir",
        path: view.path,
        sha: view.sha,
        entries: view.entries,
        next_cursor: encodeDirCursor(view.next),
      };
    case "file":
      return {
        type: "file",
        path: view.path,
        name: view.name,
        sha: view.sha,
        mode: view.mode,
        size: view.size,
        encoding: view.content === null ? "none" : "base64",
        content: view.content ?? "",
        download_url: rawUrl(ctx, input.owner, input.repo, view.path, commit),
        ...(view.window && {
          start_line: view.window.startLine,
          end_line: view.window.endLine,
          total_lines: view.window.totalLines,
          truncated: view.window.truncated,
        }),
      };
    default:
      return view;
  }
}

function browseStub(ctx: OpContext, id: string, method: string) {
  ctx.metrics.count("do.request", { class: "RepoDO", method });
  return ctx.env.REPO.getByName(id);
}

async function contentsOf(
  ctx: OpContext,
  input: Input<typeof getRootContents> &
    Partial<Pick<Input<typeof getContents>, "path" | "start_line" | "max_lines">>,
): Promise<Output<typeof getContents>> {
  const query = {
    ...(input.ref !== undefined && { ref: input.ref }),
    path: input.path ?? "",
    limit: input.per_page,
    ...((input.start_line !== undefined || input.max_lines !== undefined) && {
      window: {
        start: input.start_line ?? 1,
        ...(input.max_lines !== undefined && { max: input.max_lines }),
      },
    }),
  };
  const { entry, read } = await repoForRole(
    ctx,
    input.owner,
    input.repo,
    "contents:read",
    input.cursor === undefined ? { method: "browseContents", args: [query] } : undefined,
  );
  const after = decodeDirCursor(input.cursor);
  const found = value(
    read?.method === "browseContents"
      ? read.value
      : await browseStub(ctx, entry.id, "browseContents").browseContents({
          ...query,
          ...(after !== undefined && { after }),
        }),
  );
  // An earlier object (while a deploy rolls out) reads the whole file: try again.
  if (input.start_line !== undefined || input.max_lines !== undefined)
    if (found.view.type !== "file" || found.view.window === undefined)
      throw new OperationError(409, "busy", "The repository is busy; try again.");
  return contentsOutput(ctx, input, found);
}

export function getContentsOperation(
  ctx: OpContext,
  input: Input<typeof getContents>,
): Promise<Output<typeof getContents>> {
  return contentsOf(ctx, input);
}

export function getRootContentsOperation(
  ctx: OpContext,
  input: Input<typeof getRootContents>,
): Promise<Output<typeof getRootContents>> {
  return contentsOf(ctx, input);
}

export async function getReadmeOperation(
  ctx: OpContext,
  input: Input<typeof getReadme>,
): Promise<Output<typeof getReadme>> {
  const { entry, read } = await repoForRole(ctx, input.owner, input.repo, "contents:read", {
    method: "browseReadme",
    args: [input.ref],
  });
  const result =
    read?.method === "browseReadme"
      ? read.value
      : await browseStub(ctx, entry.id, "browseReadme").browseReadme(input.ref);
  return contentsOutput(ctx, input, value(result));
}

/** The `repos.codeowners.errors` operation (GitHub's). */
export async function getCodeOwnersErrorsOperation(
  ctx: OpContext,
  input: Input<typeof getCodeOwnersErrors>,
): Promise<Output<typeof getCodeOwnersErrors>> {
  const stub = await repoStub(ctx, input.owner, input.repo);
  ctx.metrics.count("do.request", { class: "RepoDO", method: "codeOwnersErrors" });
  const { errors, truncated, file, commit } = value(await stub.codeOwnersErrors(input.ref));
  // An earlier object (while a deploy rolls out) answers without the file read: try again.
  if (!file || typeof commit !== "string")
    throw new OperationError(409, "busy", "The repository is busy; try again.");
  return {
    errors: errors.map((e) => ({ ...e })),
    ...(truncated && { truncated: true }),
    file: { path: file.path, sha: file.sha },
    sha: commit,
  };
}

const isFlag = (flag: "1" | "true" | "0" | "false" | undefined) =>
  flag === undefined ? undefined : flag === "1" || flag === "true";

export async function getTreeOperation(
  ctx: OpContext,
  input: Input<typeof getTree>,
): Promise<Output<typeof getTree>> {
  const stub = await repoStub(ctx, input.owner, input.repo);
  const cursor = input.cursor === undefined ? undefined : decodeTreeCursor(input.cursor);
  const recursive = isFlag(input.recursive) ?? false;
  const includeDirs = isFlag(input.include_dirs);
  // Paged, through a method an earlier object lacks (it fails, never ignores the paging).
  const paged =
    cursor !== undefined ||
    input.prefix !== undefined ||
    includeDirs !== undefined ||
    input.include_meta !== undefined ||
    input.per_page !== undefined;
  let listing: TreeListing;
  if (paged) {
    ctx.metrics.count("do.request", { class: "RepoDO", method: "browseTreePage" });
    listing = value(
      await stub.browseTreePage({
        ref: input.tree_sha,
        recursive,
        ...(input.prefix !== undefined && { prefix: input.prefix }),
        ...(includeDirs !== undefined && { includeDirs }),
        ...(isFlag(input.include_meta) && { includeMeta: true }),
        ...(input.per_page !== undefined && { limit: input.per_page }),
        ...(cursor && { after: cursor }),
      }),
    );
  } else {
    ctx.metrics.count("do.request", { class: "RepoDO", method: "browseTree" });
    listing = value(await stub.browseTree(input.tree_sha, recursive));
  }
  // An earlier object (while a deploy rolls out) answers without a position: none to go on from.
  const next = listing.next ?? null;
  return {
    sha: listing.sha,
    tree: listing.entries,
    truncated: listing.truncated,
    next_cursor: next && listing.commit ? encodeTreeCursor(listing.commit, next) : null,
  };
}

/** A tree cursor: the commit (20 bytes), the position's kind (1), then its path's bytes. */
function encodeTreeCursor(commit: string, at: TreePosition): string {
  const bytes = new Uint8Array(OID_BYTES + 1 + at.path.length);
  bytes.set(Uint8Array.from(commit.match(/../g) ?? [], (b) => Number.parseInt(b, 16)));
  bytes[OID_BYTES] = at.kind;
  bytes.set(at.path, OID_BYTES + 1);
  return encodeBytesCursor(bytes);
}

function decodeTreeCursor(cursor: string): TreePosition & { readonly commit: string } {
  const bytes = decodeBytesCursor(cursor);
  if (
    !bytes ||
    bytes.length <= OID_BYTES + 1 ||
    bytes.length > OID_BYTES + 1 + MAX_TREE_CURSOR_PATH_BYTES
  )
    throw invalidCursor();
  const kind = bytes[OID_BYTES];
  const path = bytes.slice(OID_BYTES + 1);
  if ((kind !== 0 && kind !== 1 && kind !== 2) || path.includes(0)) throw invalidCursor();
  if (path[0] === 0x2f || path.at(-1) === 0x2f || hasEmptySegment(path)) throw invalidCursor();
  const commit = Array.from(bytes.subarray(0, OID_BYTES), (b) => b.toString(16).padStart(2, "0"));
  return { commit: commit.join(""), path, kind };
}

function hasEmptySegment(path: Uint8Array): boolean {
  for (let i = 1; i < path.length; i++) if (path[i] === 0x2f && path[i - 1] === 0x2f) return true;
  return false;
}

/** The longest path a cursor may name (`DEFAULT_MAX_PATH_BYTES`). */
const MAX_CURSOR_PATH_BYTES = 4096;
const HEX_COMMIT = /^[0-9a-f]{40}$/;
const CURSOR_KEYS = ["b", "c", "n", "w"];

export function encodePathCursor(cursor: object | null): string | null {
  return cursor && encodeBytesCursor(new TextEncoder().encode(JSON.stringify(cursor)));
}

/**
 * A path list's cursor, checked for shape only: its numbers and names change
 * only what its own caller is told, and its commit is resolved like any ref.
 */
function decodePathCursor(cursor: string): PathCursor {
  const bytes = decodeBytesCursor(cursor);
  let value: unknown;
  try {
    value =
      bytes && JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    throw invalidCursor();
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidCursor();
  const { c, n, b, w } = value as Record<string, unknown>;
  const count = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
  if (
    Object.keys(value).sort().join() !== CURSOR_KEYS.join() ||
    typeof c !== "string" ||
    !HEX_COMMIT.test(c) ||
    !count(n) ||
    !count(b) ||
    !(w === null || validPosition(w))
  )
    throw invalidCursor();
  return value as PathCursor;
}

/** `[base64 of a path's bytes, kind]`: 0 a file handled, 1 a directory handled, 2 one to enter. */
function validPosition(w: unknown): boolean {
  if (!Array.isArray(w) || w.length !== 2 || typeof w[0] !== "string") return false;
  if (w[1] !== 0 && w[1] !== 1 && w[1] !== 2) return false;
  let text: string;
  try {
    text = atob(w[0]);
  } catch {
    return false;
  }
  if (text.length === 0 || text.length > MAX_CURSOR_PATH_BYTES) return false;
  if (text.includes("\0")) return false;
  return text.split("/").every((name) => name.length > 0);
}

export async function listPathsOperation(
  ctx: OpContext,
  input: Input<typeof listPaths>,
): Promise<Output<typeof listPaths>> {
  const stub = await repoStub(ctx, input.owner, input.repo);
  const cursor = input.cursor === undefined ? undefined : decodePathCursor(input.cursor);
  ctx.metrics.count("do.request", { class: "RepoDO", method: "browsePaths" });
  const page = value(
    await stub.browsePaths({
      ...(input.ref !== undefined && { ref: input.ref }),
      ...(cursor && { cursor }),
      perPage: input.per_page,
    }),
  );
  return {
    commit: page.commit,
    tree: page.tree,
    state: page.state,
    reason: page.reason,
    paths: page.paths,
    visited: page.visited,
    total_paths: page.totalPaths,
    unlisted_names: page.unlistedNames,
    next_cursor: encodePathCursor(page.next),
    retry_after_ms: page.retryAfterMs,
  };
}

/** The `repos.archives.get` operation: starts or finds the archive, and links the download route. */
export async function getArchiveOperation(
  ctx: OpContext,
  input: Input<typeof getArchive>,
): Promise<Output<typeof getArchive>> {
  const entry = await repoFor(ctx, input.owner, input.repo, "contents:read");
  ctx.metrics.count("do.request", { class: "RepoDO", method: "archive" });
  const status = value(
    await ctx.env.REPO.getByName(entry.id).archive({
      ...(input.ref !== undefined && { ref: input.ref }),
      format: input.format,
      prefix: `${entry.ownerHandle}-${entry.name}`,
    }),
  );
  const route = input.format === "zip" ? "zipball" : "tarball";
  const url = new URL(
    `/api/repos/${entry.ownerHandle}/${entry.name}/${route}/${status.commit}`,
    ctx.requestOrigin,
  );
  return {
    state: status.state,
    commit: status.commit,
    size: status.state === "ready" ? status.bytes : null,
    download_url: url.href,
  };
}
