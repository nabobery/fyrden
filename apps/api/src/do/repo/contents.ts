import { MemoryWaitTimeoutError } from "@fyrden/adapters-cloudflare/git";
import {
  BINARY_SNIFF_BYTES,
  type CursorName,
  compareTreeEntries,
  type DiffCursor,
  FILE_MODES,
  GitObjectError,
  isBinary,
  isTreeMode,
  type ObjectReader,
  type Oid,
  oidFromHex,
  oidToHex,
  type TreeEntry,
  treeEntries,
} from "@fyrden/git-core";
import { pathSegments } from "../../git/cache/object-check.js";
import { ReadBudgetError } from "../../git/live-reader.js";
import { type Browsed, BUSY, fail, guarded, type RepoBrowse } from "./browse.js";

/*
 * Files and directories at a commit: what a path names (a directory's
 * entries, a file's content, a symlink's target, a submodule's commit),
 * the README, a whole tree listed recursively, and a file's raw bytes.
 * Every answer starts from a commit this repository has (RepoBrowse
 * resolves it) and walks down from that commit's tree, so nothing is read
 * by a bare object id. Trees are read entry by entry (`treeEntries`), so a
 * listing holds what it returns, not whole parsed trees.
 *
 * Names are shown as UTF-8; a name that is not valid UTF-8 is shown with
 * replacement characters and cannot be asked for by path.
 */

/** Limits of the file operations. Proposed. */
export const CONTENTS_POLICY = {
  /** Largest file whose content a JSON answer carries (GitHub's contents API: 1 MiB). */
  maxInlineBytes: 1024 * 1024,
  /** Largest file the raw route serves (Workers RPC carries 32 MiB). */
  maxRawBytes: 24 * 1024 * 1024,
  /** Entries a recursive tree listing returns at most (it is then `truncated`). */
  maxTreeEntries: 10_000,
  /**
   * Bytes of tree bodies a recursive listing holds at once (each directory
   * it is inside, while it lists a deeper one); it stops there, `truncated`.
   */
  maxHeldTreeBytes: 32 * 1024 * 1024,
  /** Entries a tree listing's page walks at most, those it leaves out included. Proposed. */
  maxWalkedEntries: 100_000,
  /** Largest file a line window is cut from (blame's largest object). Proposed. */
  maxWindowFileBytes: 4 * 1024 * 1024,
  /** Bytes of the file one line window holds at most, counted as stored (before base64). */
  maxWindowBytes: 64 * 1024,
} as const;

/** The lines of a file to answer with, from 1. */
export interface LineWindow {
  readonly start: number;
  /** Lines at most; as many as `maxWindowBytes` allows when absent. */
  readonly max?: number;
}

export type EntryType = "file" | "dir" | "symlink" | "submodule";

export interface EntryView {
  readonly type: EntryType;
  readonly name: string;
  readonly path: string;
  readonly sha: string;
  /** Git's mode, in octal (`100644`, `100755`, `120000`, `040000`, `160000`). */
  readonly mode: string;
}

/** Where a directory page starts: the directory's tree and the entry's position in it. */
export interface DirCursor {
  readonly tree: string;
  readonly index: number;
}

export type ContentsView =
  | {
      readonly type: "dir";
      readonly path: string;
      readonly sha: string;
      readonly entries: EntryView[];
      /** Where the next page starts; null on the last. */
      readonly next: DirCursor | null;
    }
  | {
      readonly type: "file";
      readonly path: string;
      readonly name: string;
      readonly sha: string;
      readonly mode: string;
      readonly size: number;
      /** Base64; null when the file is larger than a JSON answer carries. */
      readonly content: string | null;
      /** With a line window: the lines `content` holds. */
      readonly window?: {
        readonly startLine: number;
        /** The last line held; `startLine - 1` when none is. */
        readonly endLine: number;
        readonly totalLines: number;
        /** Fewer lines than asked for (or than are left): `maxWindowBytes` was reached. */
        readonly truncated: boolean;
      };
    }
  | {
      readonly type: "symlink";
      readonly path: string;
      readonly name: string;
      readonly sha: string;
      readonly size: number;
      /** The target as UTF-8 (lossy for other bytes); `content` has its exact bytes. */
      readonly target: string;
      /** The target's bytes, base64. */
      readonly content: string;
    }
  | {
      readonly type: "submodule";
      readonly path: string;
      readonly name: string;
      readonly sha: string;
    };

export interface TreeItem {
  readonly path: string;
  readonly mode: string;
  readonly type: "blob" | "tree" | "commit";
  readonly sha: string;
  /** A blob's size, when asked for. */
  readonly size?: number;
}

export interface TreeListing {
  readonly commit: string;
  /** The tree listed: the commit's, or the directory's below it. */
  readonly sha: string;
  readonly entries: TreeItem[];
  /**
   * Not every entry is listed: too many, more trees than one request may
   * read, or a tree below the root that cannot be read.
   */
  readonly truncated: boolean;
  /** Where another request goes on; null when the listing is whole or cannot go on. */
  readonly next: TreePosition | null;
}

const PREFETCH_BATCH = 1_000;

const utf8 = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });

/** What `path` names in the commit `ref` names, with that commit's id. */
export function contents(
  browse: RepoBrowse,
  input: {
    readonly ref?: string;
    readonly path: string;
    readonly after?: DirCursor;
    readonly limit: number;
    readonly window?: LineWindow;
  },
  policy: Pick<typeof CONTENTS_POLICY, "maxWindowFileBytes" | "maxWindowBytes"> = CONTENTS_POLICY,
): Promise<Browsed<{ commit: string; view: ContentsView }>> {
  return guarded(async () => {
    const at = await browse.resolveTree(input.ref);
    if (!at.ok) return at;
    const segments = pathSegments(input.path);
    if (!segments) return invalidPath(input.path);
    return browse.reading(async (reader) => {
      const found = await walk(reader, at.value.tree, segments, input.path);
      if (!found.ok) return found;
      if (input.window) {
        const view = await windowOf(browse, reader, found.value, input.path, input.window, policy);
        if (!view.ok) return view;
        return { ok: true, value: { commit: oidToHex(at.value.commit), view: view.value } };
      }
      const view = await viewOf(browse, reader, found.value, input.path, input);
      if (!view.ok) return view;
      return { ok: true, value: { commit: oidToHex(at.value.commit), view: view.value } };
    });
  });
}

/**
 * A file's lines from `window.start`: as many as `window.max` asks for and
 * the window's bytes allow, cut at a line's end (a single line larger than
 * the window is cut at a UTF-8 character's start within it). Lines end at
 * a line feed; a last line without one counts too.
 */
async function windowOf(
  browse: RepoBrowse,
  reader: ObjectReader,
  entry: TreeEntry,
  path: string,
  window: LineWindow,
  policy: Pick<typeof CONTENTS_POLICY, "maxWindowFileBytes" | "maxWindowBytes">,
): Promise<Browsed<ContentsView>> {
  if (entryType(entry.mode) !== "file")
    return fail(
      422,
      "not_a_file",
      `start_line and max_lines read a file's lines; ${path} is not a file.`,
    );
  const header = await reader.readHeader(entry.oid);
  if (header?.type !== "blob") return unreadable();
  if (header.size > policy.maxWindowFileBytes)
    return fail(
      422,
      "too_large",
      `Lines are read from files of at most ${policy.maxWindowFileBytes} bytes; use download_url.`,
    );
  const hold = browse.hold(header.size);
  if (!hold) return BUSY;
  try {
    const object = await reader.readObject(entry.oid);
    if (object?.type !== "blob") return unreadable();
    if (isBinary(object.bytes))
      return fail(
        422,
        "binary_file",
        `${path} is binary (a NUL in its first ${BINARY_SNIFF_BYTES} bytes): it has no lines.`,
      );
    const cut = lineWindow(object.bytes, window, policy.maxWindowBytes);
    browse.take(2 * Math.ceil((cut.bytes.length * 4) / 3));
    return {
      ok: true,
      value: {
        type: "file",
        path,
        name: path.split("/").at(-1) ?? "",
        sha: oidToHex(entry.oid),
        mode: modeText(entry.mode),
        size: header.size,
        content: toBase64(cut.bytes),
        window: {
          startLine: window.start,
          endLine: window.start + cut.lines - 1,
          totalLines: cut.totalLines,
          truncated: cut.truncated,
        },
      },
    };
  } finally {
    hold.release();
  }
}

const LF = 0x0a;

/** The bytes of `window`'s lines in `bytes`, at most `maxBytes` of them. */
export function lineWindow(
  bytes: Uint8Array,
  window: LineWindow,
  maxBytes: number,
): { bytes: Uint8Array; lines: number; totalLines: number; truncated: boolean } {
  let totalLines = 0;
  let from = -1;
  let to = -1;
  let lines = 0;
  let truncated = false;
  let lineStart = 0;
  const wanted = window.max ?? Number.POSITIVE_INFINITY;
  while (lineStart < bytes.length) {
    const feed = bytes.indexOf(LF, lineStart);
    const lineEnd = feed < 0 ? bytes.length : feed + 1;
    totalLines++;
    if (totalLines === window.start) from = lineStart;
    if (from >= 0 && to < 0 && totalLines >= window.start) {
      if (lines >= wanted) to = lineStart;
      else if (lineEnd - from > maxBytes) {
        truncated = true;
        to = lines > 0 ? lineStart : codePointStart(bytes, from + maxBytes, from);
        if (lines === 0) lines = 1;
      } else lines++;
    }
    lineStart = lineEnd;
  }
  if (from < 0) return { bytes: new Uint8Array(0), lines: 0, totalLines, truncated: false };
  return { bytes: bytes.subarray(from, to < 0 ? bytes.length : to), lines, totalLines, truncated };
}

function codePointStart(bytes: Uint8Array, at: number, floor: number): number {
  let cut = at;
  for (let back = 0; back < 3 && cut > floor && ((bytes[cut] as number) & 0xc0) === 0x80; back++)
    cut--;
  return cut === floor ? at : cut;
}

/**
 * The README in the root of the commit `ref` names: `README.md`, then other
 * README files by extension (`.md`, `.markdown`, none, `.txt`, ...), then
 * by name.
 */
export function readme(
  browse: RepoBrowse,
  ref: string | undefined,
): Promise<Browsed<{ commit: string; view: ContentsView }>> {
  return guarded(async () => {
    const at = await browse.resolveTree(ref);
    if (!at.ok) return at;
    return browse.reading(async (reader) => {
      const root = await readTree(reader, at.value.tree);
      if (!root) return unreadable();
      // The best so far only: a root can hold very many README.* files.
      let chosen: { entry: TreeEntry; name: string } | undefined;
      for (const entry of treeEntries(root)) {
        if (entry.mode !== FILE_MODES.file && entry.mode !== FILE_MODES.executable) continue;
        if (!isReadmeName(entry.name)) continue;
        const name = utf8.decode(entry.name);
        if (!/^readme(\.[^.]+)?$/i.test(name)) continue;
        if (
          !chosen ||
          readmeRank(name) - readmeRank(chosen.name) < 0 ||
          (readmeRank(name) === readmeRank(chosen.name) && compareText(name, chosen.name) < 0)
        )
          chosen = { entry, name };
      }
      if (!chosen) return fail(404, "readme_not_found", "The repository has no README.");
      const view = await viewOf(browse, reader, chosen.entry, chosen.name, { limit: 0 });
      if (!view.ok) return view;
      return { ok: true, value: { commit: oidToHex(at.value.commit), view: view.value } };
    });
  });
}

const README_ORDER = [".md", ".markdown", "", ".txt", ".rst", ".adoc", ".org"];

/** Whether a name starts with "readme", ignoring ASCII case (before decoding it). */
function isReadmeName(name: Uint8Array): boolean {
  const readme = [0x72, 0x65, 0x61, 0x64, 0x6d, 0x65];
  return name.length >= 6 && readme.every((c, i) => ((name[i] as number) | 0x20) === c);
}

function readmeRank(name: string): number {
  if (name === "README.md") return -1;
  const dot = name.indexOf(".");
  const rank = README_ORDER.indexOf(dot < 0 ? "" : name.slice(dot).toLowerCase());
  return rank < 0 ? README_ORDER.length : rank;
}

/**
 * The tree of the commit `ref` names (or of a directory below it,
 * `prefix`): its entries, or with `recursive` every entry below it in
 * `git ls-tree -r -t` order, from `after` when given. Each directory's
 * subtrees are looked up together. A listing ends once it holds `limit`
 * entries (at most `maxTreeEntries`), once it has walked `maxWalkedEntries`
 * entries (directories it leaves out included), once the walk has spent its reads,
 * at a subtree that cannot be read, or at one that would take the tree
 * bodies it holds (the directories it is inside) past `maxHeldTreeBytes`;
 * it is then `truncated`, with `next` where another request can go on
 * (none after an unreadable or too large subtree, or a request that got
 * nowhere).
 */
export function treeListing(
  browse: RepoBrowse,
  input: TreeListingInput,
  limits: {
    readonly maxTreeEntries: number;
    readonly maxHeldTreeBytes: number;
    readonly maxWalkedEntries: number;
  } = CONTENTS_POLICY,
): Promise<Browsed<TreeListing>> {
  const { recursive } = input;
  const includeDirs = input.includeDirs ?? true;
  const limit = Math.min(input.limit ?? limits.maxTreeEntries, limits.maxTreeEntries);
  return guarded(async () => {
    const at = input.after
      ? browse.verifiedTree(oidFromHex(input.after.commit))
      : await browse.resolveTree(input.ref);
    if (!at) return fail(409, "cursor_stale", "The cursor's commit is not in the repository.");
    if (!at.ok) return at;
    const base = input.prefix === undefined ? [] : pathSegments(input.prefix);
    if (!base) return invalidPath(input.prefix as string);
    const resume = input.after ? resumeBelow(positionOf(input.after), base) : null;
    if (resume === undefined)
      return fail(422, "invalid_cursor", "The cursor is not below the listed directory.");
    return browse.reading(async (reader) => {
      let tree = at.value.tree;
      if (base.length > 0) {
        const found = await walk(reader, tree, base, input.prefix as string);
        if (!found.ok) return found;
        if (!isTreeMode(found.value.mode))
          return fail(422, "not_a_directory", `${input.prefix} is not a directory.`);
        tree = found.value.oid;
      }
      // Tree bodies the listing keeps while it goes deeper are reserved from
      // the object's memory budget, shared with every request it serves.
      const rootHeader = await reader.readHeader(tree);
      if (rootHeader?.type !== "tree") return unreadable();
      const rootHold = browse.hold(rootHeader.size);
      if (!rootHold) return BUSY;
      try {
        return await listFrom(at.value.commit, tree, rootHold.bytes, base, resume);
      } finally {
        rootHold.release();
      }
    });

    async function listFrom(
      commit: Oid,
      rootTree: Oid,
      rootBytes: number,
      base: readonly Uint8Array[],
      resume: DiffCursor | null,
    ): Promise<Browsed<TreeListing>> {
      const reader = await browse.reader();
      const root = await readTree(reader, rootTree);
      if (!root) return unreadable();
      const entries: TreeItem[] = [];
      const dirs: CursorName[] = base.map((name) => ({ name, tree: true }));
      const rootPrefix = base.length === 0 ? "" : `${base.map((n) => utf8.decode(n)).join("/")}/`;
      let position: DiffCursor | null = null;
      let walked = 0;
      let stopped: "resumable" | "final" | undefined;
      const stop = (why: "resumable" | "final") => {
        stopped = why;
        return false;
      };
      const visited = (name: Uint8Array, tree: boolean, enter: boolean) => {
        position = { path: [...dirs, { name, tree }], enter };
      };
      const list = async (
        body: Uint8Array,
        prefix: string,
        held: number,
        tail: readonly CursorName[] | null,
      ): Promise<boolean> => {
        const seek = tail?.[0];
        const below = (tail?.length ?? 0) > 1 || (resume?.enter ?? false);
        // The cursor's own name was handled, unless the cursor goes on below it (or enters it).
        const placeOf = (e: TreeEntry): "skip" | "enter" | "list" => {
          if (!seek) return "list";
          const order = compareTreeEntries(e, {
            name: seek.name,
            mode: seek.tree ? FILE_MODES.tree : FILE_MODES.file,
            oid: e.oid,
          });
          if (order > 0) return "list";
          return order === 0 && below && recursive && isTreeMode(e.mode) ? "enter" : "skip";
        };
        if (recursive || input.includeMeta) {
          const room = Math.min(PREFETCH_BATCH, Math.max(1, limit - entries.length));
          const ahead: Oid[] = [];
          for (const e of treeEntries(body)) {
            if (ahead.length >= room) break;
            const place = placeOf(e);
            if (place === "skip") continue;
            if (
              place === "enter" ||
              (isTreeMode(e.mode) ? recursive : input.includeMeta && isBlobMode(e.mode))
            )
              ahead.push(e.oid);
          }
          await reader.prefetch(ahead);
        }
        for (const e of treeEntries(body)) {
          const place = placeOf(e);
          if (place === "skip") continue;
          const enterOnly = place === "enter";
          if (!enterOnly && (entries.length >= limit || walked >= limits.maxWalkedEntries))
            return stop("resumable");
          if (!enterOnly) walked++;
          const path = prefix + utf8.decode(e.name);
          const type = isTreeMode(e.mode)
            ? "tree"
            : e.mode === FILE_MODES.gitlink
              ? "commit"
              : "blob";
          if (!enterOnly) {
            let size: number | undefined;
            if (input.includeMeta && type === "blob") {
              if (browse.reads >= browse.policy.walkReads) return stop("resumable");
              const header = await reader.readHeader(e.oid);
              if (header?.type !== "blob") return stop("final");
              size = header.size;
            }
            if (type !== "tree" || includeDirs) {
              browse.take(2 * path.length + (size === undefined ? 120 : 140));
              entries.push({
                path,
                mode: modeText(e.mode),
                type,
                sha: oidToHex(e.oid),
                ...(size !== undefined && { size }),
              });
            }
            visited(e.name, type === "tree", type === "tree" && recursive);
          }
          if (type !== "tree" || !recursive) continue;
          if (browse.reads >= browse.policy.walkReads) return stop("resumable");
          const header = await reader.readHeader(e.oid);
          if (header?.type !== "tree" || held + header.size > limits.maxHeldTreeBytes)
            return stop("final");
          const hold = browse.hold(header.size);
          if (!hold) return stop("resumable");
          try {
            let child: Uint8Array | undefined;
            try {
              child = await readTree(reader, e.oid);
            } catch (error) {
              // Its delta needed working memory that stayed taken: stop here.
              if (error instanceof MemoryWaitTimeoutError) return stop("resumable");
              throw error;
            }
            if (!child) return stop("final");
            dirs.push({ name: e.name, tree: true });
            const rest = enterOnly && tail ? tail.slice(1) : null;
            const whole = await list(child, `${path}/`, held + child.length, rest);
            dirs.pop();
            if (!whole) return false;
          } finally {
            hold.release();
          }
          visited(e.name, true, false);
        }
        return true;
      };
      try {
        if (!(await list(root, rootPrefix, rootBytes, resume?.path.slice(base.length) ?? null)))
          stopped ??= "final";
      } catch (error) {
        // Out of reads mid-walk: what is listed so far, truncated.
        if (!(error instanceof ReadBudgetError) || position === null) throw error;
        stopped = "resumable";
      }
      const next = stopped === "resumable" && position ? cursorOf(position) : null;
      return {
        ok: true,
        value: {
          commit: oidToHex(commit),
          sha: oidToHex(rootTree),
          entries,
          truncated: stopped !== undefined,
          next,
        },
      };
    }
  });
}

/** Where a tree listing goes on: after a path, or entering a directory to list from its first entry. */
export interface TreePosition {
  /** The last path the listing passed, its bytes from the root (at most `MAX_TREE_CURSOR_PATH_BYTES`). */
  readonly path: Uint8Array;
  /** 0 a file handled, 1 a directory handled (everything below it too), 2 a directory to enter. */
  readonly kind: 0 | 1 | 2;
}

/** The longest path a tree position holds; a listing stopped past a longer one cannot go on. */
export const MAX_TREE_CURSOR_PATH_BYTES = 4096;

export interface TreeListingInput {
  readonly ref?: string;
  readonly recursive: boolean;
  /** A directory below the root to list in its place (entries' paths are still from the root). */
  readonly prefix?: string;
  /** List directories as entries (they are entered either way); default true. */
  readonly includeDirs?: boolean;
  readonly includeMeta?: boolean;
  /** Entries at most; `maxTreeEntries` when absent. */
  readonly limit?: number;
  /** Where to go on from: a previous listing's `next`, and its commit (`ref` is then not read). */
  readonly after?: TreePosition & { readonly commit: string };
}

function positionOf(cursor: TreePosition): DiffCursor {
  const names: CursorName[] = [];
  let at = 0;
  for (;;) {
    const slash = cursor.path.indexOf(0x2f, at);
    if (slash < 0) break;
    names.push({ name: cursor.path.subarray(at, slash), tree: true });
    at = slash + 1;
  }
  names.push({ name: cursor.path.subarray(at), tree: cursor.kind !== 0 });
  return { path: names, enter: cursor.kind === 2 };
}

/** `position` in owned bytes (not views of the tree bodies read); null when its path is too long. */
function cursorOf(position: DiffCursor): TreePosition | null {
  const size = position.path.reduce((n, name) => n + name.name.length + 1, -1);
  if (size > MAX_TREE_CURSOR_PATH_BYTES) return null;
  const path = new Uint8Array(size);
  let at = 0;
  for (const [i, name] of position.path.entries()) {
    if (i > 0) path[at++] = 0x2f;
    path.set(name.name, at);
    at += name.name.length;
  }
  const last = position.path.at(-1);
  return { path, kind: position.enter ? 2 : last?.tree ? 1 : 0 };
}

function resumeBelow(position: DiffCursor, base: readonly Uint8Array[]): DiffCursor | undefined {
  if (position.path.length <= base.length) return undefined;
  return base.every((name, i) => sameBytes(name, position.path[i]?.name ?? new Uint8Array(0)))
    ? position
    : undefined;
}

function isBlobMode(mode: number): boolean {
  return !isTreeMode(mode) && mode !== FILE_MODES.gitlink;
}

/** The bytes of the file (or symlink target) `path` names in the commit `ref` names. */
export function rawFile(
  browse: RepoBrowse,
  ref: string | undefined,
  path: string,
  /** The largest file read; a larger one answers 422 `too_large`. */
  maxBytes: number = CONTENTS_POLICY.maxRawBytes,
): Promise<Browsed<{ sha: string; bytes: Uint8Array; mode: number }>> {
  return guarded(async () => {
    const at = await browse.resolveTree(ref);
    if (!at.ok) return at;
    const segments = pathSegments(path);
    if (!segments || segments.length === 0) return invalidPath(path);
    return browse.reading(async (reader) => {
      const walked = await walk(reader, at.value.tree, segments, path);
      if (!walked.ok) return walked;
      const found = walked.value;
      if (isTreeMode(found.mode) || found.mode === FILE_MODES.gitlink) return notFound(path);
      const header = await reader.readHeader(found.oid);
      if (header?.type !== "blob") return notFound(path);
      if (header.size > maxBytes)
        return fail(
          422,
          "too_large",
          `The file is larger than ${maxBytes} bytes; clone the repository to get it.`,
        );
      const object = await reader.readObject(found.oid);
      if (object?.type !== "blob") return notFound(path);
      return {
        ok: true,
        value: { sha: oidToHex(found.oid), bytes: object.bytes, mode: found.mode },
      };
    });
  });
}

/**
 * The entry at `segments` below `root` (the root itself for none): 404
 * when a readable tree on the way lacks the next name or the way goes
 * through something other than a directory, 422 when a tree on the way
 * cannot be read.
 */
async function walk(
  reader: ObjectReader,
  root: Oid,
  segments: readonly Uint8Array[],
  path: string,
): Promise<Browsed<TreeEntry>> {
  let entry: TreeEntry = { mode: FILE_MODES.tree, name: new Uint8Array(0), oid: root };
  for (const name of segments) {
    if (!isTreeMode(entry.mode)) return notFound(path);
    const body = await readTree(reader, entry.oid);
    if (!body) return unreadable();
    let next: TreeEntry | undefined;
    for (const e of treeEntries(body))
      if (sameBytes(e.name, name)) {
        next = e;
        break;
      }
    if (!next) return notFound(path);
    entry = next;
  }
  return { ok: true, value: entry };
}

/**
 * A tree's body, its entries checked to be readable (a tree that does not
 * parse, or is not a tree, is undefined).
 */
async function readTree(reader: ObjectReader, oid: Oid): Promise<Uint8Array | undefined> {
  const object = await reader.readObject(oid);
  if (object?.type !== "tree") return undefined;
  try {
    for (const _ of treeEntries(object.bytes));
  } catch (error) {
    if (error instanceof GitObjectError) return undefined;
    throw error;
  }
  return object.bytes;
}

async function viewOf(
  browse: RepoBrowse,
  reader: ObjectReader,
  entry: TreeEntry,
  path: string,
  page: { readonly after?: DirCursor; readonly limit: number },
): Promise<Browsed<ContentsView>> {
  const name = path.split("/").at(-1) ?? "";
  const sha = oidToHex(entry.oid);
  if (isTreeMode(entry.mode)) {
    if (page.after && page.after.tree !== sha)
      return fail(409, "cursor_stale", "The directory changed since that page; start again.");
    const body = await readTree(reader, entry.oid);
    if (!body) return unreadable();
    const prefix = path === "" ? "" : `${path}/`;
    const start = page.after?.index ?? 0;
    const views: EntryView[] = [];
    let index = 0;
    let more = false;
    for (const e of treeEntries(body)) {
      if (index++ < start) continue;
      if (views.length === page.limit) {
        more = true;
        break;
      }
      const entryName = utf8.decode(e.name);
      browse.take(4 * entryName.length + 2 * prefix.length + 160);
      views.push({
        type: entryType(e.mode),
        name: entryName,
        path: prefix + entryName,
        sha: oidToHex(e.oid),
        mode: modeText(e.mode),
      });
    }
    return {
      ok: true,
      value: {
        type: "dir",
        path,
        sha,
        entries: views,
        next: more ? { tree: sha, index: start + views.length } : null,
      },
    };
  }
  if (entry.mode === FILE_MODES.gitlink)
    return { ok: true, value: { type: "submodule", path, name, sha } };
  const header = await reader.readHeader(entry.oid);
  if (header?.type !== "blob") return unreadable();
  if (entry.mode === FILE_MODES.symlink) {
    const target = await reader.readObject(entry.oid);
    if (!target) return unreadable();
    browse.take(6 * target.bytes.length);
    return {
      ok: true,
      value: {
        type: "symlink",
        path,
        name,
        sha,
        size: header.size,
        target: utf8.decode(target.bytes),
        content: toBase64(target.bytes),
      },
    };
  }
  let content: string | null = null;
  if (header.size <= CONTENTS_POLICY.maxInlineBytes) {
    const object = await reader.readObject(entry.oid);
    if (!object) return unreadable();
    browse.take(2 * Math.ceil((object.bytes.length * 4) / 3));
    content = toBase64(object.bytes);
  }
  return {
    ok: true,
    value: {
      type: "file",
      path,
      name,
      sha,
      mode: modeText(entry.mode),
      size: header.size,
      content,
    },
  };
}

function entryType(mode: number): EntryType {
  if (isTreeMode(mode)) return "dir";
  if (mode === FILE_MODES.gitlink) return "submodule";
  if (mode === FILE_MODES.symlink) return "symlink";
  return "file";
}

/** Git's mode text, six digits as `git ls-tree` prints it. */
function modeText(mode: number): string {
  return mode.toString(8).padStart(6, "0");
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192)
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

const notFound = (path: string) =>
  fail(404, "path_not_found", `Nothing is at ${path || "the root"} in that commit.`);
const invalidPath = (path: string) => fail(422, "invalid_path", `${path} is not a valid path.`);
const unreadable = () =>
  fail(
    422,
    "tree_unreadable",
    "A tree on that path cannot be read; the repository may be damaged.",
  );
