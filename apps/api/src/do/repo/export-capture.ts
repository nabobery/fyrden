import type { RepoGitStorage } from "@fyrden/adapters-cloudflare/git";
import {
  EXPORT_ENTITY_FILES,
  type EXPORT_FILE_LINE_KIND,
  type ExportAsset,
  type ExportEntityFile,
  type ExportLine,
  type ExportRelease,
  type ExportRepoEntry,
} from "@fyrden/domain";

export type CaptureKind = "repo" | ExportEntityFile;

const CAPTURE_KINDS: ReadonlySet<string> = new Set<CaptureKind>([
  "repo",
  ...(Object.keys(EXPORT_ENTITY_FILES) as ExportEntityFile[]),
]);

/** Entities a page holds at most, and the bytes of its JSON (one entity always fits). */
export const CAPTURE_PAGE = { entities: 200, bytes: 2 * 1024 * 1024 } as const;

export interface PullHeadKey {
  readonly number: number;
  readonly sha: string;
}

/** Where a page starts after: a pull request head's number and sha, or any other kind's id or number. */
export type CaptureKey = number | PullHeadKey;

export interface CapturedRepo {
  readonly sourceRepoId: string;
  readonly repo: ExportRepoEntry["repo"];
  readonly sequences: ExportRepoEntry["sequences"];
  readonly consistency: ExportRepoEntry["consistency"];
}

/** An asset without the digest of its object, which the repository does not keep. */
export type CapturedAsset = Omit<ExportAsset, "sha256">;

export interface CapturedRelease extends Omit<ExportRelease, "assets"> {
  readonly assets: readonly CapturedAsset[];
}

export type CapturedLine = {
  readonly [F in ExportEntityFile]: F extends "releases"
    ? CapturedRelease
    : ExportLine<(typeof EXPORT_FILE_LINE_KIND)[F]>;
};

export type CapturedEntity = CapturedRepo | CapturedLine[ExportEntityFile];

export type CapturePageRequest = {
  /** Entities wanted, 1 to `CAPTURE_PAGE.entities`. */
  readonly limit: number;
  /** The epoch and ownership generation the export started under (none for its first page). */
  readonly expected?: { readonly epochGen: number; readonly ownerGen: number };
} & (
  | { readonly kind: "repo"; readonly after: null }
  | {
      readonly kind: ExportEntityFile;
      /** The key the page starts after; null for the first. */
      readonly after: CaptureKey | null;
    }
);

interface CaptureAt {
  readonly sourceRepoId: string;
  readonly epochGen: number;
  readonly ownerGen: number;
  /** The repository's latest event sequence when the page was read. */
  readonly sourceSeq: number;
  readonly refsVersion: number;
}

export interface CapturePosition extends CaptureAt {
  readonly repo: CapturedRepo;
}

/**
 * Pages read at different times agree only while the export's write fence
 * holds the repository still; nothing here holds it. The position each page
 * carries is where it was read.
 */
export interface CapturePage extends CaptureAt {
  readonly entities: readonly CapturedEntity[];
  /**
   * The key to ask the next page after; null when the kind is done. A page
   * that fills its `limit` exactly names a key even when nothing follows, so
   * a kind can end with an empty page.
   */
  readonly next: CaptureKey | null;
}

export interface CaptureSources {
  /** Null without an identity, or once the repository is being deleted. */
  position(): CapturePosition | null;
  /** In key order, at most `limit`; each read only as it is iterated. */
  rows(
    kind: ExportEntityFile,
    after: CaptureKey | null,
    limit: number,
  ): Iterable<{ readonly key: CaptureKey; readonly entity: CapturedEntity }>;
}

const OID = /^[0-9a-f]{40}$/;
const isCount = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

function isKeyOf(kind: CaptureKind, after: unknown): boolean {
  if (after === null) return true;
  if (kind === "repo") return false;
  if (kind !== "pullHeads") return isCount(after);
  const key = after as Partial<PullHeadKey>;
  return (
    typeof after === "object" &&
    isCount(key.number) &&
    typeof key.sha === "string" &&
    OID.test(key.sha)
  );
}

const encoder = new TextEncoder();
const sizeOf = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
const LONGEST_KEY: PullHeadKey = { number: Number.MAX_SAFE_INTEGER, sha: "0".repeat(40) };

/**
 * Reads one page: `gone` without a repository to capture, `stale` when its
 * epoch or ownership is no longer the export's. Each entity is read only
 * once it is the page's next, and the page stops before its JSON would pass
 * `CAPTURE_PAGE.bytes` (one entity always fits).
 */
export function readCapturePage(
  sources: CaptureSources,
  request: CapturePageRequest,
): CapturePage | "stale" | "gone" {
  const { kind, after, limit, expected } = request;
  if (!CAPTURE_KINDS.has(kind)) throw new RangeError(`unknown capture kind: ${kind}`);
  if (!isKeyOf(kind, after)) throw new RangeError(`after must be null or a key of ${kind}`);
  if (!Number.isInteger(limit) || limit < 1 || limit > CAPTURE_PAGE.entities)
    throw new RangeError(`limit must be an integer from 1 to ${CAPTURE_PAGE.entities}`);
  const position = sources.position();
  if (!position) return "gone";
  if (
    expected &&
    (expected.epochGen !== position.epochGen || expected.ownerGen !== position.ownerGen)
  )
    return "stale";
  const { repo, ...at } = position;
  if (kind === "repo") return { ...at, entities: [repo], next: null };
  const entities: CapturedEntity[] = [];
  let bytes = sizeOf({ ...at, entities: [], next: LONGEST_KEY });
  let last: CaptureKey | undefined;
  let read = 0;
  let full = false;
  for (const { key, entity } of sources.rows(kind, after, limit)) {
    read++;
    const size = sizeOf(entity) + (entities.length > 0 ? 1 : 0);
    if (entities.length > 0 && bytes + size > CAPTURE_PAGE.bytes) {
      full = true;
      break;
    }
    entities.push(entity);
    bytes += size;
    last = key;
  }
  const more = full || read === limit;
  return { ...at, entities, next: more && last !== undefined ? last : null };
}

type Row = Record<string, SqlStorageValue>;

interface Projection<F extends ExportEntityFile, R extends Row> {
  readonly sql: string;
  readonly bind: (after: CaptureKey | null, limit: number) => unknown[];
  readonly key: (row: R) => CaptureKey;
  readonly line: (row: R) => CapturedLine[F];
}

const byNumber = (after: CaptureKey | null, limit: number) => [
  (after as number | null) ?? 0,
  limit,
];
const chain = (json: string | null): string[] =>
  json === null ? [] : (JSON.parse(json) as string[]);

/** A subject's labels (kept when the label is deleted since) and assignees, as stored. */
const SUBJECT_META = `
  (SELECT json_group_array(label_id) FROM subject_labels l WHERE l.number = s.number) AS labels,
  (SELECT json_group_array(json_array(principal, root, assigned_at))
     FROM subject_assignees a WHERE a.number = s.number) AS assignees`;

type SubjectMetaRow = { milestone: number | null; labels: string; assignees: string };

function subjectMeta(row: SubjectMetaRow) {
  const assignees = JSON.parse(row.assignees) as [string, string, number][];
  return {
    milestone: row.milestone,
    labels: (JSON.parse(row.labels) as number[]).sort((a, b) => a - b),
    assignees: assignees
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([principal, root, assignedAt]) => ({ principal, root, assignedAt })),
  };
}

type IssueRow = SubjectMetaRow & {
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  state_reason: CapturedLine["issues"]["stateReason"];
  duplicate_of: number | null;
  locked: number;
  lock_reason: CapturedLine["issues"]["lockReason"];
  author_id: string;
  author_root: string;
  author_act: string | null;
  closed_at: number | null;
  closed_by: string | null;
  created_at: number;
  updated_at: number;
};

const issues: Projection<"issues", IssueRow> = {
  sql: `SELECT number, title, body, state, state_reason, duplicate_of, locked, lock_reason,
          author_id, author_root, author_act, closed_at, closed_by, created_at, updated_at,
          milestone, ${SUBJECT_META}
        FROM issues s WHERE number > ? ORDER BY number LIMIT ?`,
  bind: byNumber,
  key: (r) => r.number,
  line: (r) => ({
    number: r.number,
    title: r.title,
    body: r.body,
    state: r.state,
    stateReason: r.state_reason,
    duplicateOf: r.duplicate_of,
    locked: r.locked === 1,
    lockReason: r.lock_reason,
    authorId: r.author_id,
    authorRoot: r.author_root,
    authorActChain: chain(r.author_act),
    closedAt: r.closed_at,
    closedBy: r.closed_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ...subjectMeta(r),
  }),
};

type TombstoneRow = { number: number; deleted_at: number; deleted_by: string | null };

const issueTombstones: Projection<"issueTombstones", TombstoneRow> = {
  sql: `SELECT number, deleted_at, deleted_by FROM issue_tombstones
        WHERE number > ? ORDER BY number LIMIT ?`,
  bind: byNumber,
  key: (r) => r.number,
  line: (r) => ({ number: r.number, deletedAt: r.deleted_at, deletedBy: r.deleted_by }),
};

type PullRow = SubjectMetaRow & {
  number: number;
  title: string;
  body: string | null;
  state: CapturedLine["pulls"]["state"];
  draft: number;
  author_id: string;
  author_root: string;
  author_act: string | null;
  base_ref: string;
  base_sha: string;
  head_ref: string;
  head_sha: string;
  head_repo_id: string | null;
  head_ref_deleted: number;
  maintainer_can_modify: number;
  locked: number;
  lock_reason: CapturedLine["pulls"]["lockReason"];
  closed_at: number | null;
  merge_commit_sha: string | null;
  merged_by: string | null;
  merged_at: number | null;
  last_pusher: string | null;
  last_push_at: number | null;
  approvals_after: number;
  created_at: number;
  updated_at: number;
};

const pulls: Projection<"pulls", PullRow> = {
  sql: `SELECT number, title, body, state, draft, author_id, author_root, author_act, base_ref,
          base_sha, head_ref, head_sha, head_repo_id, head_ref_deleted, maintainer_can_modify,
          locked, lock_reason, closed_at, merge_commit_sha, merged_by, merged_at, last_pusher,
          last_push_at, approvals_after, created_at, updated_at, milestone, ${SUBJECT_META}
        FROM pull_requests s WHERE number > ? ORDER BY number LIMIT ?`,
  bind: byNumber,
  key: (r) => r.number,
  line: (r) => ({
    number: r.number,
    title: r.title,
    body: r.body,
    state: r.state,
    draft: r.draft === 1,
    authorId: r.author_id,
    authorRoot: r.author_root,
    authorActChain: chain(r.author_act),
    baseRef: r.base_ref,
    baseSha: r.base_sha,
    headRef: r.head_ref,
    headSha: r.head_sha,
    head:
      r.head_repo_id === null ? { kind: "same" } : { kind: "fork", sourceRepoId: r.head_repo_id },
    headRefDeleted: r.head_ref_deleted === 1,
    maintainerCanModify: r.maintainer_can_modify === 1,
    locked: r.locked === 1,
    lockReason: r.lock_reason,
    closedAt: r.closed_at,
    mergeCommitSha: r.merge_commit_sha,
    mergedBy: r.merged_by,
    mergedAt: r.merged_at,
    lastPusher: r.last_pusher,
    lastPushAt: r.last_push_at,
    approvalsAfterReview: r.approvals_after === 0 ? null : r.approvals_after,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    ...subjectMeta(r),
  }),
};

type PullHeadRow = { pr_number: number; sha: string };

const pullHeads: Projection<"pullHeads", PullHeadRow> = {
  sql: `SELECT pr_number, sha FROM pull_heads WHERE (pr_number, sha) > (?, ?)
        ORDER BY pr_number, sha LIMIT ?`,
  bind: (after, limit) => {
    const key = after as PullHeadKey | null;
    return [key?.number ?? 0, key?.sha ?? "", limit];
  },
  key: (r) => ({ number: r.pr_number, sha: r.sha }),
  line: (r) => ({ number: r.pr_number, sha: r.sha }),
};

type CommentRow = {
  comment_id: number;
  number: number;
  author_id: string;
  author_root: string;
  act_chain: string | null;
  body: string;
  created_at: number;
  updated_at: number;
};

const comments: Projection<"comments", CommentRow> = {
  sql: `SELECT comment_id, number, author_id, author_root, act_chain, body, created_at, updated_at
        FROM comments WHERE comment_id > ? ORDER BY comment_id LIMIT ?`,
  bind: byNumber,
  key: (r) => r.comment_id,
  line: (r) => ({
    id: r.comment_id,
    number: r.number,
    authorId: r.author_id,
    authorRoot: r.author_root,
    actChain: chain(r.act_chain),
    body: r.body,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }),
};

type ReviewRow = {
  review_id: number;
  pr_number: number;
  reviewer_id: string;
  reviewer_root: string;
  by_agent: number;
  act_chain: string | null;
  state: CapturedLine["reviews"]["state"];
  commit_sha: string;
  body: string | null;
  submitted_at: number;
  dismissed_at: number | null;
  dismissed_by: string | null;
  dismissal_message: string | null;
};

const reviews: Projection<"reviews", ReviewRow> = {
  sql: `SELECT review_id, pr_number, reviewer_id, reviewer_root, by_agent, act_chain, state,
          commit_sha, body, submitted_at, dismissed_at, dismissed_by, dismissal_message
        FROM reviews WHERE review_id > ? ORDER BY review_id LIMIT ?`,
  bind: byNumber,
  key: (r) => r.review_id,
  line: (r) => ({
    id: r.review_id,
    number: r.pr_number,
    reviewerId: r.reviewer_id,
    reviewerRoot: r.reviewer_root,
    byAgent: r.by_agent === 1,
    actChain: chain(r.act_chain),
    state: r.state,
    commitSha: r.commit_sha,
    body: r.body,
    submittedAt: r.submitted_at,
    dismissedAt: r.dismissed_at,
    dismissedBy: r.dismissed_by,
    dismissalMessage: r.dismissal_message,
  }),
};

type ThreadRow = {
  thread_id: number;
  pr_number: number;
  commit_sha: string;
  merge_base_sha: string | null;
  path: string;
  side: CapturedLine["reviewThreads"]["side"];
  line: number;
  start_line: number | null;
  resolved_at: number | null;
  resolved_by: string | null;
};

const reviewThreads: Projection<"reviewThreads", ThreadRow> = {
  sql: `SELECT thread_id, pr_number, commit_sha, merge_base_sha, path, side, line, start_line,
          resolved_at, resolved_by
        FROM review_threads WHERE thread_id > ? ORDER BY thread_id LIMIT ?`,
  bind: byNumber,
  key: (r) => r.thread_id,
  line: (r) => ({
    id: r.thread_id,
    number: r.pr_number,
    commitSha: r.commit_sha,
    mergeBaseSha: r.merge_base_sha,
    path: r.path,
    side: r.side,
    line: r.line,
    startLine: r.start_line,
    resolvedAt: r.resolved_at,
    resolvedBy: r.resolved_by,
  }),
};

type ReviewCommentRow = {
  comment_id: number;
  pr_number: number;
  thread_id: number;
  in_reply_to: number | null;
  author_id: string;
  author_root: string;
  act_chain: string | null;
  body: string;
  created_at: number;
  updated_at: number;
};

const reviewComments: Projection<"reviewComments", ReviewCommentRow> = {
  sql: `SELECT comment_id, pr_number, thread_id, in_reply_to, author_id, author_root, act_chain,
          body, created_at, updated_at
        FROM review_comments WHERE comment_id > ? ORDER BY comment_id LIMIT ?`,
  bind: byNumber,
  key: (r) => r.comment_id,
  line: (r) => ({
    id: r.comment_id,
    number: r.pr_number,
    threadId: r.thread_id,
    inReplyTo: r.in_reply_to,
    authorId: r.author_id,
    authorRoot: r.author_root,
    actChain: chain(r.act_chain),
    body: r.body,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }),
};

type LabelRow = {
  id: number;
  name: string;
  color: string;
  description: string | null;
  is_default: number;
  created_at: number;
  updated_at: number;
};

const labels: Projection<"labels", LabelRow> = {
  sql: `SELECT id, name, color, description, is_default, created_at, updated_at
        FROM labels WHERE id > ? ORDER BY id LIMIT ?`,
  bind: byNumber,
  key: (r) => r.id,
  line: (r) => ({
    id: r.id,
    name: r.name,
    color: r.color,
    description: r.description,
    isDefault: r.is_default === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }),
};

type MilestoneRow = {
  number: number;
  title: string;
  description: string | null;
  state: "open" | "closed";
  due_on: number | null;
  closed_at: number | null;
  creator: string;
  created_at: number;
  updated_at: number;
};

const milestones: Projection<"milestones", MilestoneRow> = {
  sql: `SELECT number, title, description, state, due_on, closed_at, creator, created_at, updated_at
        FROM milestones WHERE number > ? ORDER BY number LIMIT ?`,
  bind: byNumber,
  key: (r) => r.number,
  line: (r) => ({
    number: r.number,
    title: r.title,
    description: r.description,
    state: r.state,
    dueOn: r.due_on,
    closedAt: r.closed_at,
    creator: r.creator,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }),
};

type ReleaseRow = {
  id: number;
  tag_name: string;
  name: string | null;
  body: string | null;
  draft: number;
  prerelease: number;
  author: string;
  tag_oid: string | null;
  commit_oid: string | null;
  published_at: number | null;
  created_at: number;
  updated_at: number;
  assets: string;
};

type AssetTuple = [number, string, string, number, string, number, number];

const releases: Projection<"releases", ReleaseRow> = {
  sql: `SELECT id, tag_name, name, body, draft, prerelease, author,
          CASE WHEN tag_oid IS NULL THEN NULL ELSE lower(hex(tag_oid)) END AS tag_oid,
          CASE WHEN commit_oid IS NULL THEN NULL ELSE lower(hex(commit_oid)) END AS commit_oid,
          published_at, created_at, updated_at,
          (SELECT json_group_array(
             json_array(a.id, a.name, a.content_type, a.bytes, a.uploader, a.created_at, a.updated_at))
           FROM release_assets a WHERE a.release_id = r.id) AS assets
        FROM releases r WHERE id > ? ORDER BY id LIMIT ?`,
  bind: byNumber,
  key: (r) => r.id,
  line: (r) => ({
    id: r.id,
    tagName: r.tag_name,
    name: r.name,
    body: r.body,
    draft: r.draft === 1,
    prerelease: r.prerelease === 1,
    author: r.author,
    tagOid: r.tag_oid,
    commitOid: r.commit_oid,
    publishedAt: r.published_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    assets: (JSON.parse(r.assets) as AssetTuple[])
      .sort(([a], [b]) => a - b)
      .map(([id, name, contentType, bytes, uploader, createdAt, updatedAt]) => ({
        id,
        name,
        contentType,
        bytes,
        uploader,
        createdAt,
        updatedAt,
      })),
  }),
};

const PROJECTIONS: { readonly [F in ExportEntityFile]: Projection<F, never> } = {
  issues,
  issueTombstones,
  pulls,
  pullHeads,
  comments,
  reviews,
  reviewThreads,
  reviewComments,
  labels,
  milestones,
  releases,
};

type MetaRow = {
  repo_id: string;
  epoch_gen: number;
  owner_gen: number;
  source_seq: number;
  name: string | null;
  visibility: CapturedRepo["repo"]["visibility"] | null;
  description: string | null;
  pushed_at: number | null;
  created_at: number;
  deleting_at: number | null;
  next_number: number;
  next_label_id: number;
  next_milestone: number;
};

const AUTOINCREMENT = {
  comment: "comments",
  review: "reviews",
  thread: "review_threads",
  reviewComment: "review_comments",
  release: "releases",
  asset: "release_assets",
} as const;

export class RepoCapture implements CaptureSources {
  constructor(private readonly git: RepoGitStorage) {}

  get #sql() {
    return this.git.context.storage.sql;
  }

  position(): CapturePosition | null {
    const [meta] = this.#sql
      .exec<MetaRow>(
        `SELECT repo_id, epoch_gen, owner_gen, source_seq, name, visibility, description,
           pushed_at, created_at, deleting_at, next_number, next_label_id, next_milestone
         FROM repo_meta WHERE id = 1`,
      )
      .toArray();
    if (!meta || meta.deleting_at !== null || meta.name === null || meta.visibility === null)
      return null;
    // The next value each sequence would give: past every id it ever gave, deleted ones' too.
    const used = new Map(
      this.#sql
        .exec<{ name: string; seq: number }>(
          "SELECT name, seq FROM sqlite_sequence WHERE name IN (SELECT value FROM json_each(?))",
          JSON.stringify(Object.values(AUTOINCREMENT)),
        )
        .toArray()
        .map((row) => [row.name, row.seq]),
    );
    const next = (table: string) => (used.get(table) ?? 0) + 1;
    const at = {
      sourceRepoId: meta.repo_id,
      epochGen: meta.epoch_gen,
      ownerGen: meta.owner_gen,
      sourceSeq: meta.source_seq,
      refsVersion: this.git.refStore.state().version,
    };
    return {
      ...at,
      repo: {
        sourceRepoId: meta.repo_id,
        repo: {
          name: meta.name,
          visibility: meta.visibility,
          description: meta.description,
          defaultBranch: this.git.refStore.head(),
          pushedAt: meta.pushed_at,
          createdAt: meta.created_at,
        },
        sequences: {
          number: meta.next_number,
          label: meta.next_label_id,
          milestone: meta.next_milestone,
          comment: next(AUTOINCREMENT.comment),
          review: next(AUTOINCREMENT.review),
          thread: next(AUTOINCREMENT.thread),
          reviewComment: next(AUTOINCREMENT.reviewComment),
          release: next(AUTOINCREMENT.release),
          asset: next(AUTOINCREMENT.asset),
        },
        consistency: {
          epochGen: at.epochGen,
          ownerGen: at.ownerGen,
          sourceSeq: at.sourceSeq,
          refsVersion: at.refsVersion,
        },
      },
    };
  }

  *rows(
    kind: ExportEntityFile,
    after: CaptureKey | null,
    limit: number,
  ): Generator<{ key: CaptureKey; entity: CapturedEntity }> {
    const projection = PROJECTIONS[kind] as unknown as Projection<ExportEntityFile, Row>;
    for (const row of this.#sql.exec<Row>(projection.sql, ...projection.bind(after, limit)))
      yield { key: projection.key(row), entity: projection.line(row) };
  }
}
