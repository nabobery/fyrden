import { HANDLE_SHAPE, MAX_HANDLE_LENGTH } from "@fyrden/domain";
import { z } from "zod";
import { defineOperation } from "../src/op.js";
import { REPO_NAME_PATTERN } from "./repos.js";

const Owner = z
  .string()
  .min(1)
  .max(MAX_HANDLE_LENGTH)
  .regex(HANDLE_SHAPE)
  .describe("The owner's handle.");
const Repo = z.string().regex(REPO_NAME_PATTERN).describe("The repository's name.");
const Ref = z
  .string()
  .min(1)
  .max(1024)
  .optional()
  .describe("A branch, a tag or a full commit SHA; the default branch when absent.");
const Path = z
  .string()
  .min(1)
  .max(4096)
  .describe("A path from the repository's root, `a/b/c.txt`.");
const Sha = z.string().describe("A full object SHA (40 hex digits).");
const Mode = z
  .string()
  .describe("Git's mode in octal: `100644`, `100755`, `120000`, `040000`, `160000`.");

const Entry = z.object({
  type: z.enum(["file", "dir", "symlink", "submodule"]),
  name: z.string(),
  path: z.string(),
  sha: Sha,
  mode: Mode,
});

/** What a path names: a directory page, a file, a symlink or a submodule (GitHub's `type`). */
export const Contents = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("dir"),
    path: z.string(),
    sha: Sha,
    entries: z.array(Entry),
    next_cursor: z
      .string()
      .nullable()
      .describe("Pass as `cursor` for the next page of entries; null on the last page."),
  }),
  z.object({
    type: z.literal("file"),
    path: z.string(),
    name: z.string(),
    sha: Sha,
    mode: Mode,
    size: z.number().int(),
    encoding: z.enum(["base64", "none"]).describe("`none` when the file is too large to include."),
    content: z
      .string()
      .describe(
        "The file's bytes, base64; empty when `encoding` is `none`. With `start_line` or `max_lines`: the window's bytes.",
      ),
    download_url: z.string().describe("The raw bytes at the same commit (the same token works)."),
    start_line: z.number().int().optional().describe("With a window: its first line, from 1."),
    end_line: z
      .number()
      .int()
      .optional()
      .describe("With a window: its last line; `start_line - 1` when it holds none."),
    total_lines: z.number().int().optional().describe("With a window: the file's lines."),
    truncated: z
      .boolean()
      .optional()
      .describe("With a window: it holds fewer lines than asked for, or than are left (64 KiB)."),
  }),
  z.object({
    type: z.literal("symlink"),
    path: z.string(),
    name: z.string(),
    sha: Sha,
    size: z.number().int(),
    target: z.string().describe("The target as UTF-8 (other bytes are replaced; see `content`)."),
    content: z.string().describe("The target's exact bytes, base64."),
  }),
  z.object({ type: z.literal("submodule"), path: z.string(), name: z.string(), sha: Sha }),
]);

const ContentsInput = {
  owner: Owner,
  repo: Repo,
  ref: Ref,
  per_page: z.coerce
    .number()
    .int()
    .min(1)
    .max(1000)
    .default(1000)
    .describe("Directory entries per page, 1-1000."),
  cursor: z.string().max(64).optional().describe("From a previous page's `next_cursor`."),
};

const LineNumber = z.coerce.number().int().min(1);

export const getContents = defineOperation({
  id: "repos.contents.get",
  method: "GET",
  path: "/repos/{owner}/{repo}/contents/{path+}",
  summary: "Get repository content",
  description:
    "What a path names at a branch, tag or commit: a directory's entries (in git's order, a page at a time), a file and its content (base64, up to 1 MiB; larger files have `encoding: none` and are read through `download_url`, which needs a role on the repository, or with git), a symlink and its target, or a submodule and its commit. With `start_line` or `max_lines`, a file's lines instead: from `start_line` (1 without it), `max_lines` at most, in `content` (base64 of the file's bytes as stored: they need not be UTF-8), with `start_line`, `end_line`, `total_lines` and `truncated`. Lines end at a line feed, and a last line without one counts. A window holds at most 64 KiB of the file's bytes, counted before base64: it ends at the last whole line that fits (`truncated`), or, when its first line alone is larger, within that line at the start of a UTF-8 character. A `start_line` past the end answers no lines. A window is read from a regular file of at most 4 MiB (422 `too_large` above that, `binary_file` for one with a NUL in its first 8,000 bytes, `not_a_file` for a directory, a symlink or a submodule).",
  input: z.object({
    ...ContentsInput,
    path: Path,
    start_line: LineNumber.max(10_000_000)
      .optional()
      .describe("A file's first line to read, from 1."),
    max_lines: LineNumber.max(65_536).optional().describe("A file's lines to read at most."),
  }),
  output: Contents,
  permission: "contents:read",
  principals: ["user", "agent"],
  rateLimit: "read",
  idempotency: "none",
  publicRead: true,
  mcp: {
    tool: "get_file_contents",
    title: "Get a file or directory",
    description: "Read a file, or list a directory, at a branch, tag or commit.",
    readOnly: true,
  },
});

export const getRootContents = defineOperation({
  id: "repos.contents.root",
  method: "GET",
  path: "/repos/{owner}/{repo}/contents",
  summary: "List the repository's root directory",
  description: "The root directory's entries at a branch, tag or commit, a page at a time.",
  input: z.object(ContentsInput),
  output: Contents,
  permission: "contents:read",
  principals: ["user", "agent"],
  rateLimit: "read",
  idempotency: "none",
  publicRead: true,
  mcp: {
    tool: "get_root_contents",
    title: "List the root directory",
    description: "List a repository's root directory at a branch, tag or commit.",
    readOnly: true,
  },
});

export const getReadme = defineOperation({
  id: "repos.readme.get",
  method: "GET",
  path: "/repos/{owner}/{repo}/readme",
  summary: "Get the README",
  description:
    "The README file in the root directory at a branch, tag or commit (`README.md` first, then other README files).",
  input: z.object({ owner: Owner, repo: Repo, ref: Ref }),
  output: Contents,
  permission: "contents:read",
  principals: ["user", "agent"],
  rateLimit: "read",
  idempotency: "none",
  publicRead: true,
  mcp: {
    tool: "get_readme",
    title: "Get the README",
    description: "Read a repository's README at a branch, tag or commit.",
    readOnly: true,
  },
});

export const getCodeOwnersErrors = defineOperation({
  id: "repos.codeowners.errors",
  method: "GET",
  path: "/repos/{owner}/{repo}/codeowners/errors",
  summary: "List CODEOWNERS errors",
  description:
    "The errors of the CODEOWNERS file a pull request onto a branch, tag or commit would read (`.github/`, the root, `docs/`: the first location holding a regular file), in line order. Syntax only: owners that do not exist or cannot write are not listed (a merge needing code owners' review names them when a rule's owners all fail to qualify). Each error's `source` is cut to 1,024 characters; an answer of more than 1 MiB stops early with Fyrden's `truncated: true`. 404 when the ref names no commit or no CODEOWNERS file is there.",
  input: z.object({ owner: Owner, repo: Repo, ref: Ref }),
  output: z.object({
    errors: z.array(
      z.object({
        line: z.number().int().describe("From 1; 0 for the file as a whole."),
        column: z
          .number()
          .int()
          .describe("From 1, where the error starts; 0 for the file as a whole."),
        kind: z.string(),
        source: z.string().describe("The line as written (cut to 1,024 characters)."),
        suggestion: z.string().nullable(),
        message: z.string(),
        path: z.string().describe("The CODEOWNERS file's path."),
      }),
    ),
    truncated: z.boolean().optional().describe("Fyrden: more errors than one answer carries."),
    file: z
      .object({ path: z.string(), sha: z.string().describe("The file's blob SHA.") })
      .describe(
        "Fyrden: the file read, the one GitHub's locations make effective (errors or none).",
      ),
    sha: z.string().describe("Fyrden: the commit the file was read at."),
  }),
  permission: "contents:read",
  principals: ["user", "agent"],
  rateLimit: "read",
  idempotency: "none",
  mcp: {
    tool: "get_codeowners_errors",
    title: "List CODEOWNERS errors",
    description:
      "The syntax errors of the CODEOWNERS file at a branch, tag or commit (default: the default branch), with line, column, kind, the line and a suggestion.",
    readOnly: true,
  },
});

const Flag = z.enum(["1", "true", "0", "false"]);

export const getTree = defineOperation({
  id: "repos.trees.get",
  method: "GET",
  path: "/repos/{owner}/{repo}/git/trees/{tree_sha+}",
  summary: "Get a tree",
  description:
    "The root tree of a branch, tag or commit (`tree_sha` names one of them: a bare tree SHA is not accepted), with `recursive` every file and directory below it, as `git ls-tree -r -t` lists them. `prefix` lists a directory below the root in its place (paths are still from the root; 404 `path_not_found` when nothing is there, 422 `not_a_directory` for a file). A listing holds `per_page` entries at most (10,000 without it); one that holds fewer than every entry, or ends at a tree one request may not read (too many reads, too large, unreadable), is `truncated`. Follow `next_cursor` while it is not null for the rest, sending the same `prefix` (422 `invalid_cursor` for a cursor outside it): it pins the commit, so `tree_sha` is ignored (409 `cursor_stale` once the repository no longer has that commit). A page can be short, even empty, and still have a next one. A truncated answer with a null `next_cursor` cannot go on.",
  input: z.object({
    owner: Owner,
    repo: Repo,
    tree_sha: z.string().min(1).max(1024).describe("A branch, a tag or a commit SHA."),
    recursive: Flag.optional().describe("`1` or `true` lists every entry below the root."),
    prefix: Path.optional().describe("A directory to list in place of the root, `a/b`."),
    include_dirs: Flag.optional().describe(
      "`0` or `false` leaves directories out of the entries (they are still listed into).",
    ),
    include_meta: Flag.optional().describe("`1` or `true` gives each blob's `size`."),
    per_page: z.coerce
      .number()
      .int()
      .min(1)
      .max(10_000)
      .optional()
      .describe("Entries per page at most, 1-10000; 10000 without it."),
    cursor: z
      .string()
      .max(8192)
      .optional()
      .describe("From a previous page's `next_cursor`; it pins the commit."),
  }),
  output: z.object({
    sha: Sha.describe("The tree listed: the root tree's SHA, or the `prefix` directory's."),
    tree: z.array(
      z.object({
        path: z.string(),
        mode: Mode,
        type: z.enum(["blob", "tree", "commit"]),
        sha: Sha,
        size: z.number().int().optional().describe("With `include_meta`: a blob's size in bytes."),
      }),
    ),
    truncated: z.boolean(),
    next_cursor: z
      .string()
      .nullable()
      .describe("Pass as `cursor` for the next page; null when there is none."),
  }),
  permission: "contents:read",
  principals: ["user", "agent"],
  rateLimit: "read",
  idempotency: "none",
  publicRead: true,
  mcp: {
    tool: "list_files",
    title: "List a repository's files",
    description:
      "List the files and directories of a branch, tag or commit, or of a directory in it, in pages.",
    readOnly: true,
  },
});

export const listPaths = defineOperation({
  id: "repos.paths.list",
  method: "GET",
  path: "/repos/{owner}/{repo}/paths",
  summary: "List a tree's file paths",
  description:
    "Every file path of a branch, tag or commit, in git's order and in pages: files, symlinks and submodules, no directories. Follow `next_cursor` until it is null, then read `state`; check each page's `state` first, since `busy` repeats its cursor, to send again only after `retry_after_ms`. A page may be short or even empty and still have a next one. `complete` comes only on the last page; `incomplete` with a reason other than `more_pages` is true as far as it goes but will never be whole (the rest of the tree is not described); `unavailable` is an answer to try again later. Names that are not valid UTF-8 are left out and counted in each page's `unlisted_names`.",
  input: z.object({
    owner: Owner,
    repo: Repo,
    ref: Ref,
    cursor: z
      .string()
      .max(8192)
      .optional()
      .describe("From a previous page's `next_cursor`; it pins the commit, so `ref` is ignored."),
    per_page: z.coerce
      .number()
      .int()
      .min(1)
      .max(10_000)
      .default(1000)
      .describe("Paths per page at most, 1-10000; a page can hold fewer."),
  }),
  output: z.object({
    commit: Sha.describe("The commit listed."),
    tree: Sha.describe("Its root tree."),
    state: z.enum(["complete", "incomplete", "unavailable"]),
    reason: z
      .enum([
        "more_pages",
        "too_many_paths",
        "too_many_bytes",
        "tree_too_large",
        "too_deep",
        "path_too_long",
        "malformed_tree",
        "too_much_work",
        "busy",
        "unreadable",
      ])
      .nullable()
      .describe("Why the answer is not `complete`; null when it is."),
    paths: z.array(z.string()),
    visited: z.number().int().describe("Paths passed so far, this page's and left-out ones too."),
    total_paths: z
      .number()
      .int()
      .nullable()
      .describe("Every path, left-out ones too, when a finished stored list knows it; else null."),
    unlisted_names: z
      .number()
      .int()
      .describe("Names left out of this page because they are not valid UTF-8; add them up."),
    next_cursor: z
      .string()
      .nullable()
      .describe("Pass as `cursor` for the next page; null when there is no next one."),
    retry_after_ms: z.number().int().nullable().describe("With `busy`: how long to wait."),
  }),
  permission: "contents:read",
  principals: ["user", "agent"],
  rateLimit: "read",
  idempotency: "none",
  mcp: {
    tool: "list_paths",
    title: "List every file path",
    description:
      "Every file path of a branch, tag or commit, in pages; use list_files for modes and SHAs.",
    readOnly: true,
  },
});
