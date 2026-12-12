import { assetName } from "../releases/assets.js";
import {
  type ExportFormatError,
  MAX_LINE_BYTES,
  MAX_REPORTED_ERRORS,
  sqliteNocaseKey,
  utf8Length,
} from "./format.js";
import {
  type EntityLine,
  type EntityLineKind,
  EXPORT_BOUNDS,
  type ExportRepoEntry,
  FILE_LINE_KIND,
  type FileDescriptor,
  parseEntityLine,
} from "./schema-v1.js";

/**
 * A file's bytes so far; a lower bound once a line past the count was
 * skipped or a line the cap refuses was counted by its UTF-16 length.
 */
interface ByteCount {
  bytes: number;
  exact: boolean;
}

function countLine(total: ByteCount, line: string): void {
  if (line.length >= MAX_LINE_BYTES) {
    total.bytes += line.length + 1;
    total.exact = false;
  } else total.bytes += utf8Length(line) + 1;
}

const bytesDisagree = (total: ByteCount, declared: number): boolean =>
  total.exact ? total.bytes !== declared : total.bytes > declared;

/**
 * The order a repository's files are fed in. Each reference points to an
 * earlier file, except a few forward ones (`duplicateOf`, a pull request's
 * head and review cutoff, a reply to a later comment) that are held until
 * their targets arrive.
 */
export const VALIDATION_ORDER = [
  "labels",
  "milestones",
  "issues",
  "issueTombstones",
  "pulls",
  "pullHeads",
  "reviews",
  "reviewThreads",
  "reviewComments",
  "comments",
  "releases",
  "missingObjects",
] as const;
export type ValidatedFile = (typeof VALIDATION_ORDER)[number];

const LINE_KIND: Record<ValidatedFile, EntityLineKind> = {
  ...FILE_LINE_KIND,
  missingObjects: "missingObject",
};

/**
 * The keys and relations validating `entry`'s repository holds at most,
 * from its declared counts alone: what an importer admits against its
 * limit before reading the repository's files. The objects `finish`
 * returns are its output, at most the keys it held.
 */
export function validationKeysOf(entry: ExportRepoEntry): number {
  const n = (f: keyof ExportRepoEntry["files"]) => entry.files[f].count;
  // Object ids named by entities: held as sets, then copied once into the result.
  const objects =
    3 * n("pulls") + // base, head, merge commit
    n("pullHeads") +
    n("reviews") +
    2 * n("reviewThreads") + // commit, merge base
    2 * n("releases") + // tag object, commit
    entry.git.missingObjects.count;
  const keys =
    n("labels") + // name keys
    n("milestones") + // titles
    2 * n("issues") + // subject kinds, pending duplicateOf
    n("issueTombstones") +
    3 * n("pulls") + // kind, pending head, pending cutoff
    n("reviewThreads") + // thread's pull
    2 * n("reviewComments") + // comment's thread, pending reply
    n("releases") + // tag
    entry.assets.count + // asset ids
    EXPORT_BOUNDS.releaseAssets + // one release's asset names
    1 + // the last key, for order
    2 * objects +
    n("pulls"); // current heads, listed twice in the result
  return Math.min(keys, Number.MAX_SAFE_INTEGER);
}

/** The objects a repository's entities require, for `checkBundleRefs`; each list sorted. */
export interface RequiredObjects {
  /** Current pull request heads and bases, published releases' tags and commits. */
  readonly mustHave: readonly string[];
  /** Earlier heads, reviewed and threaded commits, merge results; none also in `mustHave`. */
  readonly historical: readonly string[];
  /** What `missing-objects.jsonl` lists. */
  readonly missing: readonly string[];
  /**
   * Each pull request's current head (`headSha`), also in `mustHave`: the
   * objects the bundle must hold as commits, since each becomes a ref the
   * import rebuilds. Other required objects may be of any type.
   */
  readonly currentHeads: readonly string[];
}

export type RepoValidation =
  | { readonly ok: true; readonly value: RequiredObjects }
  | { readonly ok: false; readonly errors: readonly ExportFormatError[] };

type Path = (string | number)[];
type SubjectKind = "issue" | "pull" | "tombstone";

/**
 * Checks one repository's files against each other and its entry, fed
 * line by line in `VALIDATION_ORDER`: hard references resolve to their
 * kind, the destination's unique keys are unique, keys strictly increase,
 * ids and pointers stay below their sequences, and line counts, bytes and
 * asset totals equal the declared ones. Soft pointers (a deleted
 * milestone, label or reply parent) are kept as they are. It holds at
 * most `validationKeysOf(entry)` keys, and stops collecting errors at
 * `MAX_REPORTED_ERRORS`.
 */
export class RepoArchiveValidator {
  readonly #entry: ExportRepoEntry;
  readonly #hasPrincipal: (id: string) => boolean;
  readonly #bound: number;
  readonly #errors: ExportFormatError[] = [];
  #first: ExportFormatError | undefined;
  #file = 0;
  readonly #lines = new Map<ValidatedFile, { count: number } & ByteCount>();
  #lastKey: readonly (number | string)[] | undefined;

  readonly #labelNames = new Set<string>();
  readonly #milestoneTitles = new Set<string>();
  readonly #subjects = new Map<number, SubjectKind>();
  readonly #pendingDuplicates: { line: number; target: number }[] = [];
  readonly #pendingHeads = new Map<number, { line: number; sha: string }>();
  readonly #pendingCutoffs = new Map<number, { line: number; pull: number }[]>();
  #pendingCutoffCount = 0;
  readonly #threadPulls = new Map<number, number>();
  readonly #commentThreads = new Map<number, number>();
  readonly #pendingReplies: { line: number; parent: number; thread: number }[] = [];
  readonly #tags = new Set<string>();
  readonly #assetIds = new Set<number>();
  #releaseAssetNames = new Set<string>();
  #assets = 0;
  #assetBytes = 0n;
  readonly #present = new Set<string>();
  readonly #currentHeads = new Set<string>();
  readonly #historical = new Set<string>();
  readonly #missing: string[] = [];
  #peak = 0;

  constructor(entry: ExportRepoEntry, options: { readonly hasPrincipal: (id: string) => boolean }) {
    this.#entry = entry;
    this.#hasPrincipal = options.hasPrincipal;
    this.#bound = validationKeysOf(entry);
  }

  /** The most keys held at once so far. */
  get retainedKeys(): number {
    return this.#peak;
  }

  #report(code: ExportFormatError["code"], message: string, path: Path): void {
    const error = { code, message, path };
    this.#first ??= error;
    if (this.#errors.length < MAX_REPORTED_ERRORS) this.#errors.push(error);
  }

  #declared(file: ValidatedFile) {
    return file === "missingObjects" ? this.#entry.git.missingObjects : this.#entry.files[file];
  }

  /**
   * Feeds one line of `file`, without its newline. Returns the first error
   * the line raised, if any: a line past the file's declared count or a
   * file fed after a later one is not read at all. `finish` reports the
   * errors, up to `MAX_REPORTED_ERRORS`.
   */
  add(file: ValidatedFile, line: string): ExportFormatError | undefined {
    this.#first = undefined;
    const index = VALIDATION_ORDER.indexOf(file);
    if (index < this.#file) {
      this.#report("inconsistent", `fed after ${VALIDATION_ORDER[this.#file]}`, [file]);
      return this.#first;
    }
    if (index > this.#file) {
      this.#file = index;
      this.#lastKey = undefined;
    }
    const seen = this.#lines.get(file) ?? { count: 0, bytes: 0, exact: true };
    this.#lines.set(file, seen);
    const at = seen.count++;
    if (at >= this.#declared(file).count) {
      seen.exact = false;
      this.#report("inconsistent", `past the declared ${this.#declared(file).count} lines`, [
        file,
        at,
      ]);
      return this.#first;
    }
    countLine(seen, line);
    const parsed = parseEntityLine(LINE_KIND[file], line);
    if (!parsed.ok)
      this.#report(parsed.error.code, parsed.error.message, [
        file,
        at,
        ...(parsed.error.path ?? []),
      ]);
    else this.#check(file, at, parsed.value);
    this.#measure();
    return this.#first;
  }

  #measure(extra = 0): void {
    const held =
      extra +
      this.#labelNames.size +
      this.#milestoneTitles.size +
      this.#subjects.size +
      this.#pendingDuplicates.length +
      this.#pendingHeads.size +
      this.#pendingCutoffCount +
      this.#threadPulls.size +
      this.#commentThreads.size +
      this.#pendingReplies.length +
      this.#tags.size +
      this.#assetIds.size +
      this.#releaseAssetNames.size +
      this.#present.size +
      this.#currentHeads.size +
      this.#historical.size +
      this.#missing.length +
      (this.#lastKey === undefined ? 0 : 1);
    if (held > this.#peak) this.#peak = held;
    if (held > this.#bound)
      this.#report("inconsistent", `holds ${held} keys, over ${this.#bound}`, []);
  }

  #check(file: ValidatedFile, at: number, value: EntityLine<EntityLineKind>): void {
    const p = (...rest: Path): Path => [file, at, ...rest];
    const seq = this.#entry.sequences;
    const below = (value: number | null, limit: number, path: Path) => {
      if (value !== null && value >= limit)
        this.#report("inconsistent", `must be below ${limit}`, path);
    };
    const actor = (id: string | null, path: Path) => {
      if (id !== null && !this.#hasPrincipal(id))
        this.#report("dangling", "not in principals.jsonl", path);
    };
    const actors = (chain: readonly string[], field: string) => {
      for (const [k, id] of chain.entries()) actor(id, p(field, k));
    };
    const increasing = (key: readonly (number | string)[], fields: readonly string[]) => {
      const last = this.#lastKey;
      this.#lastKey = key;
      if (last === undefined) return;
      for (let k = 0; k < key.length; k++) {
        if ((key[k] as number | string) > (last[k] as number | string)) return;
        if ((key[k] as number | string) < (last[k] as number | string) || k === key.length - 1) {
          this.#report("inconsistent", "keys must strictly increase", p(fields[k] as string));
          return;
        }
      }
    };
    const subject = (number: number, kind: SubjectKind) => {
      increasing([number], ["number"]);
      below(number, seq.number, p("number"));
      if (this.#subjects.has(number))
        this.#report("inconsistent", "another subject has this number", p("number"));
      else this.#subjects.set(number, kind);
    };
    const subjectMeta = (s: EntityLine<"issue"> | EntityLine<"pull">) => {
      below(s.milestone, seq.milestone, p("milestone"));
      for (const [k, l] of s.labels.entries()) below(l, seq.label, p("labels", k));
      s.assignees.forEach((a, k) => {
        actor(a.principal, p("assignees", k, "principal"));
        actor(a.root, p("assignees", k, "root"));
      });
      actor(s.authorId, p("authorId"));
      actor(s.authorRoot, p("authorRoot"));
      actors(s.authorActChain, "authorActChain");
    };
    const onPull = (number: number, field = "number") => {
      if (this.#subjects.get(number) !== "pull")
        this.#report("dangling", "not a pull request", p(field));
    };

    switch (file) {
      case "labels": {
        const l = value as EntityLine<"label">;
        increasing([l.id], ["id"]);
        below(l.id, seq.label, p("id"));
        const key = sqliteNocaseKey(l.name);
        if (this.#labelNames.has(key))
          this.#report("inconsistent", "another label has this name", p("name"));
        this.#labelNames.add(key);
        return;
      }
      case "milestones": {
        const m = value as EntityLine<"milestone">;
        increasing([m.number], ["number"]);
        below(m.number, seq.milestone, p("number"));
        if (this.#milestoneTitles.has(m.title))
          this.#report("inconsistent", "another milestone has this title", p("title"));
        this.#milestoneTitles.add(m.title);
        actor(m.creator, p("creator"));
        return;
      }
      case "issues": {
        const i = value as EntityLine<"issue">;
        subject(i.number, "issue");
        subjectMeta(i);
        actor(i.closedBy, p("closedBy"));
        if (i.duplicateOf !== null)
          this.#pendingDuplicates.push({ line: at, target: i.duplicateOf });
        return;
      }
      case "issueTombstones": {
        const t = value as EntityLine<"issueTombstone">;
        subject(t.number, "tombstone");
        actor(t.deletedBy, p("deletedBy"));
        return;
      }
      case "pulls": {
        const r = value as EntityLine<"pull">;
        subject(r.number, "pull");
        subjectMeta(r);
        actor(r.mergedBy, p("mergedBy"));
        actor(r.lastPusher, p("lastPusher"));
        if (r.head.kind === "fork" && r.head.sourceRepoId === this.#entry.sourceRepoId)
          this.#report(
            "inconsistent",
            "a fork head in its own repository is a same-repository head",
            p("head", "sourceRepoId"),
          );
        this.#pendingHeads.set(r.number, { line: at, sha: r.headSha });
        if (r.approvalsAfterReview !== null) {
          const waiting = this.#pendingCutoffs.get(r.approvalsAfterReview) ?? [];
          waiting.push({ line: at, pull: r.number });
          this.#pendingCutoffs.set(r.approvalsAfterReview, waiting);
          this.#pendingCutoffCount++;
        }
        this.#present.add(r.baseSha);
        this.#currentHeads.add(r.headSha);
        if (r.mergeCommitSha !== null) this.#historical.add(r.mergeCommitSha);
        return;
      }
      case "pullHeads": {
        const h = value as EntityLine<"pullHead">;
        increasing([h.number, h.sha], ["number", "sha"]);
        onPull(h.number);
        if (this.#pendingHeads.get(h.number)?.sha === h.sha) this.#pendingHeads.delete(h.number);
        this.#historical.add(h.sha);
        return;
      }
      case "reviews": {
        const r = value as EntityLine<"review">;
        increasing([r.id], ["id"]);
        below(r.id, seq.review, p("id"));
        onPull(r.number);
        actor(r.reviewerId, p("reviewerId"));
        actor(r.reviewerRoot, p("reviewerRoot"));
        actors(r.actChain, "actChain");
        actor(r.dismissedBy, p("dismissedBy"));
        const waiting = this.#pendingCutoffs.get(r.id);
        if (waiting !== undefined) {
          for (const w of waiting)
            if (w.pull !== r.number)
              this.#report("dangling", "names a review of another pull request", [
                "pulls",
                w.line,
                "approvalsAfterReview",
              ]);
          this.#pendingCutoffs.delete(r.id);
          this.#pendingCutoffCount -= waiting.length;
        }
        this.#historical.add(r.commitSha);
        return;
      }
      case "reviewThreads": {
        const t = value as EntityLine<"reviewThread">;
        increasing([t.id], ["id"]);
        below(t.id, seq.thread, p("id"));
        onPull(t.number);
        actor(t.resolvedBy, p("resolvedBy"));
        this.#threadPulls.set(t.id, t.number);
        this.#historical.add(t.commitSha);
        if (t.mergeBaseSha !== null) this.#historical.add(t.mergeBaseSha);
        return;
      }
      case "reviewComments": {
        const c = value as EntityLine<"reviewComment">;
        increasing([c.id], ["id"]);
        below(c.id, seq.reviewComment, p("id"));
        onPull(c.number);
        if (this.#threadPulls.get(c.threadId) !== c.number)
          this.#report("dangling", "not a thread of this pull request", p("threadId"));
        actor(c.authorId, p("authorId"));
        actor(c.authorRoot, p("authorRoot"));
        actors(c.actChain, "actChain");
        const parent = c.inReplyTo;
        if (parent !== null) {
          if (parent >= seq.reviewComment) below(parent, seq.reviewComment, p("inReplyTo"));
          else if (parent === c.id)
            this.#report("inconsistent", "replies to itself", p("inReplyTo"));
          else if (parent > c.id)
            this.#pendingReplies.push({ line: at, parent, thread: c.threadId });
          else {
            const thread = this.#commentThreads.get(parent);
            if (thread !== undefined && thread !== c.threadId)
              this.#report(
                "inconsistent",
                "replies to a comment in another thread",
                p("inReplyTo"),
              );
          }
        }
        this.#commentThreads.set(c.id, c.threadId);
        return;
      }
      case "comments": {
        const c = value as EntityLine<"comment">;
        increasing([c.id], ["id"]);
        below(c.id, seq.comment, p("id"));
        const kind = this.#subjects.get(c.number);
        if (kind !== "issue" && kind !== "pull")
          this.#report("dangling", "not an issue or pull request", p("number"));
        actor(c.authorId, p("authorId"));
        actor(c.authorRoot, p("authorRoot"));
        actors(c.actChain, "actChain");
        return;
      }
      case "releases": {
        const r = value as EntityLine<"release">;
        increasing([r.id], ["id"]);
        below(r.id, seq.release, p("id"));
        if (this.#tags.has(r.tagName))
          this.#report("inconsistent", "another release has this tag", p("tagName"));
        this.#tags.add(r.tagName);
        actor(r.author, p("author"));
        this.#releaseAssetNames = new Set();
        r.assets.forEach((a, k) => {
          if (++this.#assets > this.#entry.assets.count) {
            this.#report(
              "inconsistent",
              `past the declared ${this.#entry.assets.count} assets`,
              p("assets", k),
            );
            return;
          }
          this.#assetBytes += BigInt(a.bytes);
          below(a.id, seq.asset, p("assets", k, "id"));
          if (this.#assetIds.has(a.id))
            this.#report("inconsistent", "another asset has this id", p("assets", k, "id"));
          this.#assetIds.add(a.id);
          const named = assetName(a.name);
          if (!named.ok) this.#report("invalid", `name ${named.reason}`, p("assets", k, "name"));
          else {
            if (this.#releaseAssetNames.has(named.fold))
              this.#report(
                "inconsistent",
                "another asset of this release has this name",
                p("assets", k, "name"),
              );
            this.#releaseAssetNames.add(named.fold);
          }
          actor(a.uploader, p("assets", k, "uploader"));
        });
        if (r.tagOid !== null) this.#present.add(r.tagOid);
        if (r.commitOid !== null) this.#present.add(r.commitOid);
        return;
      }
      case "missingObjects": {
        const m = value as EntityLine<"missingObject">;
        increasing([m.oid], ["oid"]);
        this.#missing.push(m.oid);
        return;
      }
    }
  }

  /**
   * The errors found, at most `MAX_REPORTED_ERRORS` (never ok when any was
   * found, even past the cap), or the objects the repository requires.
   */
  finish(): RepoValidation {
    for (const file of VALIDATION_ORDER) {
      const seen = this.#lines.get(file) ?? { count: 0, bytes: 0, exact: true };
      const declared = this.#declared(file);
      const at: Path = file === "missingObjects" ? ["git", "missingObjects"] : ["files", file];
      if (seen.count !== declared.count)
        this.#report("inconsistent", `${seen.count} lines`, [...at, "count"]);
      if (bytesDisagree(seen, declared.bytes))
        this.#report("inconsistent", `${seen.exact ? "" : "at least "}${seen.bytes} bytes`, [
          ...at,
          "bytes",
        ]);
    }
    for (const d of this.#pendingDuplicates)
      if (!this.#subjects.has(d.target))
        this.#report("dangling", "no issue, pull request or deleted issue", [
          "issues",
          d.line,
          "duplicateOf",
        ]);
    for (const h of this.#pendingHeads.values())
      this.#report("inconsistent", "not among the pull request's heads", [
        "pulls",
        h.line,
        "headSha",
      ]);
    for (const waiting of this.#pendingCutoffs.values())
      for (const w of waiting)
        this.#report("dangling", "no such review", ["pulls", w.line, "approvalsAfterReview"]);
    for (const r of this.#pendingReplies) {
      const thread = this.#commentThreads.get(r.parent);
      if (thread !== undefined && thread !== r.thread)
        this.#report("inconsistent", "replies to a comment in another thread", [
          "reviewComments",
          r.line,
          "inReplyTo",
        ]);
    }
    if (this.#assets !== this.#entry.assets.count)
      this.#report("inconsistent", `${this.#assets} assets`, ["assets", "count"]);
    if (this.#assetBytes !== BigInt(this.#entry.assets.bytes))
      this.#report("inconsistent", `${this.#assetBytes} asset bytes`, ["assets", "bytes"]);
    if (this.#errors.length > 0) return { ok: false, errors: [...this.#errors] };
    const mustHave = [...this.#present];
    for (const oid of this.#currentHeads) if (!this.#present.has(oid)) mustHave.push(oid);
    mustHave.sort();
    const historical: string[] = [];
    for (const oid of this.#historical)
      if (!this.#present.has(oid) && !this.#currentHeads.has(oid)) historical.push(oid);
    historical.sort();
    const missing = [...this.#missing];
    const currentHeads = [...this.#currentHeads].sort();
    // The result is built while the state is still held, with no other copy: both count at the peak.
    this.#measure(mustHave.length + historical.length + missing.length + currentHeads.length);
    if (this.#errors.length > 0) return { ok: false, errors: [...this.#errors] };
    return { ok: true, value: { mustHave, historical, missing, currentHeads } };
  }
}

/**
 * `principals.jsonl`, fed line by line: each actor listed once, its
 * declared count and bytes, and which ids it lists, for each repository's
 * `RepoArchiveValidator`. A principal and the external author derived
 * from it (`X`, `ext_fyrden_X`) are two actors. Ids strictly increase.
 * Holds one key per line and the last id.
 */
export class PrincipalCatalog {
  readonly #declared: FileDescriptor;
  readonly #ids = new Set<string>();
  readonly #errors: ExportFormatError[] = [];
  #lastId: string | undefined;
  #count = 0;
  readonly #bytes: ByteCount = { bytes: 0, exact: true };

  constructor(declared: FileDescriptor) {
    this.#declared = declared;
  }

  #report(error: ExportFormatError): ExportFormatError {
    if (this.#errors.length < MAX_REPORTED_ERRORS) this.#errors.push(error);
    return error;
  }

  /** Feeds one line, without its newline; returns the error it raised, if any. */
  add(line: string): ExportFormatError | undefined {
    const at = this.#count++;
    if (at >= this.#declared.count) {
      this.#bytes.exact = false;
      return this.#report({
        code: "inconsistent",
        message: `past the declared ${this.#declared.count} lines`,
        path: ["principals", at],
      });
    }
    countLine(this.#bytes, line);
    const parsed = parseEntityLine("principal", line);
    if (!parsed.ok)
      return this.#report({
        ...parsed.error,
        path: ["principals", at, ...(parsed.error.path ?? [])],
      });
    const { id } = parsed.value;
    const last = this.#lastId;
    this.#lastId = id;
    if (last !== undefined && id <= last)
      return this.#report({
        code: "inconsistent",
        message: "ids must strictly increase",
        path: ["principals", at, "id"],
      });
    this.#ids.add(id);
    return undefined;
  }

  has(id: string): boolean {
    return this.#ids.has(id);
  }

  /** Every error found, at most `MAX_REPORTED_ERRORS`; empty when the file agrees with its descriptor. */
  finish(): ExportFormatError[] {
    if (this.#count !== this.#declared.count)
      this.#report({
        code: "inconsistent",
        message: `${this.#count} lines`,
        path: ["principals", "count"],
      });
    if (bytesDisagree(this.#bytes, this.#declared.bytes))
      this.#report({
        code: "inconsistent",
        message: `${this.#bytes.exact ? "" : "at least "}${this.#bytes.bytes} bytes`,
        path: ["principals", "bytes"],
      });
    return [...this.#errors];
  }
}
