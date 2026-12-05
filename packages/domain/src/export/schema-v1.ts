import { z } from "zod";
import { isId } from "../ids.js";
import { PRINCIPAL_ID_PREFIX } from "../principals/principal.js";
import { MAX_PLAN_NAME_LENGTH, REPO_REASON_CODES } from "./eligibility.js";
import {
  ENTITY_FILES,
  type EntityFile,
  type ExportParse,
  exportPaths,
  formatError,
  MAX_ENTITIES_PER_FILE,
  MAX_EXPORT_PLANS,
  MAX_FILE_BYTES,
  MAX_LINE_BYTES,
  parseBoundedJson,
  utf8Length,
} from "./format.js";
import { externalAuthorId, isExternalAuthorId, isPrincipalId } from "./id-map.js";

/*
 * Version 1's records, one schema per kind. Each follows the stored
 * columns, not the event rows: a bound is an allocation ceiling at or
 * above what any write path admits, and a cross-field rule only what the
 * table's own constraints guarantee, so nothing a repository holds is
 * refused on the way out. Fields that are internal, derived or
 * credential-adjacent (event versions, fencing generations, grant ids,
 * object keys, upload sessions) are not part of any record, and strict
 * objects refuse a record that carries one.
 */

/** Bounds above the product's own limits (titles 256, labels 50, …), for rows older builds stored. */
export const EXPORT_BOUNDS = {
  title: 1024,
  body: 65_536,
  refName: 1024,
  path: 4096,
  labelName: 255,
  labelDescription: 1024,
  repoName: 255,
  repoDescription: 1024,
  dismissalMessage: 4096,
  assetName: 255,
  contentType: 255,
  login: 64,
  actorId: 64,
  actChain: 16,
  subjectLabels: 1000,
  assignees: 100,
  plan: MAX_PLAN_NAME_LENGTH,
  release: 64,
  deploymentId: 255,
  handle: 64,
  labelColor: 255,
  releaseAssets: 100,
} as const;

/**
 * Version 1's enumerations, fixed with the format: a product that adds a
 * value adds it to a newer minor, so a version 1 reader never meets one it
 * does not know.
 */
export const V1_ENUMS = {
  issueState: ["open", "closed"],
  issueStateReason: ["completed", "not_planned", "duplicate", "reopened"],
  lockReason: ["off-topic", "too heated", "resolved", "spam"],
  milestoneState: ["open", "closed"],
  reviewState: ["APPROVED", "CHANGES_REQUESTED", "COMMENTED"],
  pullState: ["open", "closed", "merged"],
  commentSide: ["LEFT", "RIGHT"],
  principalType: ["user", "org", "agent", "installation"],
} as const;

/** A text's length as SQLite's `length()` counts it (code points before the first NUL), counting past `atMost` by one at most. */
function sqliteLength(text: string, atMost: number): number {
  let length = 0;
  for (const c of text) {
    if (c === "\u0000" || length > atMost) break;
    length++;
  }
  return length;
}

const safe = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positive = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const time = safe;
const oid = z
  .string()
  .length(40)
  .regex(/^[0-9a-f]{40}$/);
const sha256 = z
  .string()
  .length(64)
  .regex(/^[0-9a-f]{64}$/);
const text = (max: number) => z.string().max(max);
const repoId = z
  .string()
  .length(30)
  .refine((s) => isId(s, "rep"), "not a repository id");

/** A principal's id, or an external author's: never a token, key, grant or other id. */
const actor = z
  .string()
  .max(EXPORT_BOUNDS.actorId)
  .refine(
    (s) => isPrincipalId(s) || isExternalAuthorId(s),
    "not a principal or external author id",
  );
const actChain = z.array(actor).max(EXPORT_BOUNDS.actChain);
const lockReason = z.enum(V1_ENUMS.lockReason).nullable();

const unique = <T>(values: readonly T[]) => new Set(values).size === values.length;

/** Labels, assignees and milestone of an issue or pull request, as their tables key them. */
const subjectMeta = {
  milestone: positive.nullable(),
  labels: z
    .array(positive)
    .max(EXPORT_BOUNDS.subjectLabels)
    .refine(unique, "a label appears twice"),
  assignees: z
    .array(z.strictObject({ principal: actor, root: actor, assignedAt: time }))
    .max(EXPORT_BOUNDS.assignees)
    .refine((a) => unique(a.map((x) => x.principal)), "an assignee appears twice"),
};

export const ExportIssueSchema = z
  .strictObject({
    number: positive,
    title: text(EXPORT_BOUNDS.title),
    body: text(EXPORT_BOUNDS.body).nullable(),
    state: z.enum(V1_ENUMS.issueState),
    stateReason: z.enum(V1_ENUMS.issueStateReason).nullable(),
    duplicateOf: positive.nullable(),
    locked: z.boolean(),
    lockReason,
    authorId: actor,
    authorRoot: actor,
    authorActChain: actChain,
    closedAt: time.nullable(),
    closedBy: actor.nullable(),
    createdAt: time,
    updatedAt: time,
    ...subjectMeta,
  })
  .refine(
    (i) => {
      // As SQL evaluates the table's CHECK: a closed issue with a NULL reason makes it NULL, which
      // passes, so such an issue may carry duplicateOf or not.
      const duplicate =
        i.state !== "closed"
          ? false
          : i.stateReason === null
            ? null
            : i.stateReason === "duplicate";
      return duplicate === null || (i.duplicateOf !== null) === duplicate;
    },
    {
      message:
        "duplicateOf is set when closed as a duplicate, and not when open or closed for another reason",
      path: ["duplicateOf"],
    },
  )
  .refine((i) => (i.state === "closed") === (i.closedAt !== null), {
    message: "closedAt is set exactly when closed",
    path: ["closedAt"],
  });

export const ExportIssueTombstoneSchema = z.strictObject({
  number: positive,
  deletedAt: time,
  deletedBy: actor.nullable(),
});

export const ExportPullSchema = z.strictObject({
  number: positive,
  title: text(EXPORT_BOUNDS.title),
  body: text(EXPORT_BOUNDS.body).nullable(),
  state: z.enum(V1_ENUMS.pullState),
  draft: z.boolean(),
  authorId: actor,
  authorRoot: actor,
  authorActChain: actChain,
  baseRef: text(EXPORT_BOUNDS.refName),
  baseSha: oid,
  headRef: text(EXPORT_BOUNDS.refName),
  headSha: oid,
  /** `same`: the head branch is this repository's; `fork`: another repository's, which never becomes this one's. */
  head: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("same") }),
    z.strictObject({ kind: z.literal("fork"), sourceRepoId: repoId }),
  ]),
  headRefDeleted: z.boolean(),
  maintainerCanModify: z.boolean(),
  locked: z.boolean(),
  lockReason,
  closedAt: time.nullable(),
  mergeCommitSha: oid.nullable(),
  mergedBy: actor.nullable(),
  mergedAt: time.nullable(),
  lastPusher: actor.nullable(),
  lastPushAt: time.nullable(),
  /**
   * Approvals count only from reviews after this one of the pull request
   * (set by a retarget); null when no retarget cutoff applies, which
   * storage keeps as `approvals_after` 0.
   */
  approvalsAfterReview: positive.nullable(),
  createdAt: time,
  updatedAt: time,
  ...subjectMeta,
});

export const ExportPullHeadSchema = z.strictObject({ number: positive, sha: oid });

export const ExportCommentSchema = z.strictObject({
  id: positive,
  number: positive,
  authorId: actor,
  authorRoot: actor,
  actChain,
  body: text(EXPORT_BOUNDS.body),
  createdAt: time,
  updatedAt: time,
});

export const ExportReviewSchema = z.strictObject({
  id: positive,
  number: positive,
  reviewerId: actor,
  reviewerRoot: actor,
  byAgent: z.boolean(),
  actChain,
  state: z.enum(V1_ENUMS.reviewState),
  commitSha: oid,
  body: text(EXPORT_BOUNDS.body).nullable(),
  submittedAt: time,
  dismissedAt: time.nullable(),
  dismissedBy: actor.nullable(),
  dismissalMessage: text(EXPORT_BOUNDS.dismissalMessage).nullable(),
});

export const ExportReviewThreadSchema = z.strictObject({
  id: positive,
  number: positive,
  commitSha: oid,
  mergeBaseSha: oid.nullable(),
  path: text(EXPORT_BOUNDS.path),
  side: z.enum(V1_ENUMS.commentSide),
  line: safe,
  startLine: safe.nullable(),
  resolvedAt: time.nullable(),
  resolvedBy: actor.nullable(),
});

export const ExportReviewCommentSchema = z.strictObject({
  id: positive,
  number: positive,
  threadId: positive,
  /** May name a comment deleted since: kept as it is. */
  inReplyTo: positive.nullable(),
  authorId: actor,
  authorRoot: actor,
  actChain,
  body: text(EXPORT_BOUNDS.body),
  createdAt: time,
  updatedAt: time,
});

export const ExportLabelSchema = z.strictObject({
  id: positive,
  name: text(EXPORT_BOUNDS.labelName),
  /** Six characters, as stored (the table checks only the length). */
  color: z
    .string()
    .max(EXPORT_BOUNDS.labelColor)
    .refine((c) => sqliteLength(c, 6) === 6, "length() must be 6"),
  description: text(EXPORT_BOUNDS.labelDescription).nullable(),
  isDefault: z.boolean(),
  createdAt: time,
  updatedAt: time,
});

export const ExportMilestoneSchema = z
  .strictObject({
    number: positive,
    title: text(EXPORT_BOUNDS.title),
    description: text(EXPORT_BOUNDS.body).nullable(),
    state: z.enum(V1_ENUMS.milestoneState),
    dueOn: time.nullable(),
    closedAt: time.nullable(),
    creator: actor,
    createdAt: time,
    updatedAt: time,
  })
  .refine((m) => (m.state === "closed") === (m.closedAt !== null), {
    message: "closedAt is set exactly when closed",
    path: ["closedAt"],
  });

export const ExportAssetSchema = z.strictObject({
  id: positive,
  name: text(EXPORT_BOUNDS.assetName),
  contentType: text(EXPORT_BOUNDS.contentType),
  bytes: safe.max(MAX_FILE_BYTES),
  /** Of the object at `repos/<repo>/assets/<id>`. */
  sha256,
  uploader: actor,
  createdAt: time,
  updatedAt: time,
});

export const ExportReleaseSchema = z
  .strictObject({
    id: positive,
    tagName: text(EXPORT_BOUNDS.refName),
    name: text(EXPORT_BOUNDS.title).nullable(),
    body: text(EXPORT_BOUNDS.body).nullable(),
    draft: z.boolean(),
    prerelease: z.boolean(),
    author: actor,
    tagOid: oid.nullable(),
    commitOid: oid.nullable(),
    publishedAt: time.nullable(),
    createdAt: time,
    updatedAt: time,
    assets: z.array(ExportAssetSchema).max(EXPORT_BOUNDS.releaseAssets),
  })
  .refine(
    (r) =>
      r.draft
        ? r.tagOid === null && r.commitOid === null && r.publishedAt === null
        : r.tagOid !== null && r.commitOid !== null && r.publishedAt !== null,
    { message: "a draft has no tag, commit or publication; a published release has all three" },
  );

const PRINCIPAL_TYPE_BY_PREFIX = new Map<string, string>(
  V1_ENUMS.principalType.map((type) => [PRINCIPAL_ID_PREFIX[type], type]),
);

/** Who an exported row names: a principal of the source, or an author an earlier import could not match. */
export const ExportPrincipalSchema = z.discriminatedUnion("kind", [
  z
    .strictObject({
      kind: z.literal("principal"),
      id: actor.refine(isPrincipalId, "not a principal id"),
      type: z.enum(V1_ENUMS.principalType),
      handle: text(EXPORT_BOUNDS.handle).nullable(),
    })
    .refine((p) => PRINCIPAL_TYPE_BY_PREFIX.get(p.id.slice(0, 3)) === p.type, {
      message: "type does not match the id",
      path: ["type"],
    })
    .refine((p) => p.type !== "installation" || p.handle === null, {
      message: "an installation has no handle",
      path: ["handle"],
    }),
  z
    .strictObject({
      kind: z.literal("external"),
      id: actor.refine(isExternalAuthorId, "not an external author id"),
      system: z.enum(["fyrden", "github"]),
      sourceId: z.string().max(EXPORT_BOUNDS.actorId),
      login: text(EXPORT_BOUNDS.login).nullable(),
    })
    .refine(
      (p) => {
        try {
          const usual = externalAuthorId({ system: p.system, id: p.sourceId });
          return p.id === usual || p.id.startsWith(`${usual}_`);
        } catch {
          return false;
        }
      },
      { message: "system and sourceId do not make the id", path: ["id"] },
    ),
]);

export const ExportMissingObjectSchema = z.strictObject({ oid });

export const FileDescriptorSchema = z.strictObject({
  path: z.string().max(128),
  count: safe.max(MAX_ENTITIES_PER_FILE),
  bytes: safe.max(MAX_FILE_BYTES),
  sha256,
});
export type FileDescriptor = z.infer<typeof FileDescriptorSchema>;

const planName = z.string().min(1).max(EXPORT_BOUNDS.plan);

const SEQUENCE_KINDS = [
  "number",
  "label",
  "milestone",
  "comment",
  "review",
  "thread",
  "reviewComment",
  "release",
  "asset",
] as const;
export type SequenceKind = (typeof SEQUENCE_KINDS)[number];

const fileKeys = Object.keys(ENTITY_FILES) as EntityFile[];

/** One line of `repos.jsonl`: a repository, its git state, its files and what importing it takes. */
export const ExportRepoEntrySchema = z
  .strictObject({
    sourceRepoId: repoId,
    repo: z.strictObject({
      name: text(EXPORT_BOUNDS.repoName),
      visibility: z.enum(["public", "internal", "private"]),
      description: text(EXPORT_BOUNDS.repoDescription).nullable(),
      /** The branch HEAD names (`refs/heads/…`), held or unborn; null for none. */
      defaultBranch: z
        .string()
        .max(EXPORT_BOUNDS.refName + "refs/heads/".length)
        .startsWith("refs/heads/")
        .nullable(),
      pushedAt: time.nullable(),
      createdAt: time,
    }),
    /** The next value of each id and number sequence: above every id of its kind, deleted ones' included. */
    sequences: z.strictObject(
      Object.fromEntries(SEQUENCE_KINDS.map((k) => [k, positive])) as Record<
        SequenceKind,
        typeof positive
      >,
    ),
    /** Where the repository stood when captured; never applied on import. */
    consistency: z.strictObject({
      epochGen: safe,
      ownerGen: safe,
      sourceSeq: safe,
      refsVersion: safe,
    }),
    git: z.strictObject({
      state: z.enum(["bundle", "empty"]),
      bundle: z
        .strictObject({ path: z.string().max(128), bytes: safe.max(MAX_FILE_BYTES), sha256 })
        .nullable(),
      head: z.enum(["branch", "unborn", "none"]),
      /** Header refs other than `HEAD` and synthetic ones. */
      refs: safe,
      syntheticPrefix: z.string().regex(/^refs\/fyrden-export(?:-[1-9][0-9]{0,15})?\/$/),
      syntheticRefs: safe,
      missingObjects: FileDescriptorSchema,
    }),
    files: z.strictObject(
      Object.fromEntries(fileKeys.map((k) => [k, FileDescriptorSchema])) as Record<
        EntityFile,
        typeof FileDescriptorSchema
      >,
    ),
    assets: z.strictObject({ count: safe, bytes: safe }),
    measures: z.strictObject({
      packBytes: safe,
      declaredObjects: safe,
      /** Ref records in the bundle header, `HEAD` and synthetic refs included. */
      headerEntries: safe,
      headerBytes: safe,
      validationKeys: safe,
      estimatedRowsWritten: safe,
    }),
    /** This repository's own reasons, per plan the manifest records. */
    eligibility: z
      .array(
        z.strictObject({
          plan: planName,
          reasons: z
            .array(z.strictObject({ code: z.enum(REPO_REASON_CODES), measured: safe, limit: safe }))
            .max(REPO_REASON_CODES.length)
            .refine((r) => unique(r.map((x) => x.code)), "a reason appears twice"),
        }),
      )
      .max(MAX_EXPORT_PLANS)
      .refine((e) => unique(e.map((x) => x.plan)), "a plan appears twice"),
  })
  .superRefine((entry, ctx) => {
    const id = entry.sourceRepoId;
    if (!isId(id, "rep")) return; // already refused; paths derive only from a valid id
    const expect = (path: (string | number)[], actual: string | undefined, wanted: string) => {
      if (actual !== wanted) ctx.addIssue({ code: "custom", path, message: `must be ${wanted}` });
    };
    for (const k of fileKeys)
      expect(["files", k, "path"], entry.files[k].path, exportPaths.entities(id, k));
    expect(
      ["git", "missingObjects", "path"],
      entry.git.missingObjects.path,
      exportPaths.missingObjects(id),
    );
    const { git } = entry;
    if (git.state === "bundle") {
      if (git.bundle === null)
        ctx.addIssue({
          code: "custom",
          path: ["git", "bundle"],
          message: "a bundle state has a bundle",
        });
      else expect(["git", "bundle", "path"], git.bundle.path, exportPaths.bundle(id));
      if (git.head === "branch" && git.refs === 0)
        ctx.addIssue({
          code: "custom",
          path: ["git", "refs"],
          message: "a held default branch is one of the refs",
        });
    } else if (
      git.bundle !== null ||
      git.refs !== 0 ||
      git.syntheticRefs !== 0 ||
      git.head === "branch"
    )
      ctx.addIssue({
        code: "custom",
        path: ["git"],
        message: "an empty repository has no bundle, refs or held HEAD",
      });
    if ((entry.repo.defaultBranch === null) !== (git.head === "none"))
      ctx.addIssue({
        code: "custom",
        path: ["git", "head"],
        message: "head is none exactly without a default branch",
      });
  });

export type ExportIssue = z.infer<typeof ExportIssueSchema>;
export type ExportIssueTombstone = z.infer<typeof ExportIssueTombstoneSchema>;
export type ExportPull = z.infer<typeof ExportPullSchema>;
export type ExportPullHead = z.infer<typeof ExportPullHeadSchema>;
export type ExportComment = z.infer<typeof ExportCommentSchema>;
export type ExportReview = z.infer<typeof ExportReviewSchema>;
export type ExportReviewThread = z.infer<typeof ExportReviewThreadSchema>;
export type ExportReviewComment = z.infer<typeof ExportReviewCommentSchema>;
export type ExportLabel = z.infer<typeof ExportLabelSchema>;
export type ExportMilestone = z.infer<typeof ExportMilestoneSchema>;
export type ExportRelease = z.infer<typeof ExportReleaseSchema>;
export type ExportAsset = z.infer<typeof ExportAssetSchema>;
export type ExportPrincipal = z.infer<typeof ExportPrincipalSchema>;
export type ExportMissingObject = z.infer<typeof ExportMissingObjectSchema>;
export type ExportRepoEntry = z.infer<typeof ExportRepoEntrySchema>;

/** Every kind of JSON Lines line, by name. */
export const ENTITY_LINE_SCHEMAS = {
  principal: ExportPrincipalSchema,
  repoEntry: ExportRepoEntrySchema,
  missingObject: ExportMissingObjectSchema,
  issue: ExportIssueSchema,
  issueTombstone: ExportIssueTombstoneSchema,
  pull: ExportPullSchema,
  pullHead: ExportPullHeadSchema,
  comment: ExportCommentSchema,
  review: ExportReviewSchema,
  reviewThread: ExportReviewThreadSchema,
  reviewComment: ExportReviewCommentSchema,
  label: ExportLabelSchema,
  milestone: ExportMilestoneSchema,
  release: ExportReleaseSchema,
} as const;
export type EntityLineKind = keyof typeof ENTITY_LINE_SCHEMAS;
export type EntityLine<K extends EntityLineKind> = z.infer<(typeof ENTITY_LINE_SCHEMAS)[K]>;

/** The kind of line each repository file holds. */
export const FILE_LINE_KIND = {
  issues: "issue",
  issueTombstones: "issueTombstone",
  pulls: "pull",
  pullHeads: "pullHead",
  comments: "comment",
  reviews: "review",
  reviewThreads: "reviewThread",
  reviewComments: "reviewComment",
  labels: "label",
  milestones: "milestone",
  releases: "release",
} as const satisfies Record<EntityFile, EntityLineKind>;

const MAX_ERROR_TEXT = 200;
/** The first `MAX_ERROR_TEXT` UTF-16 units, then an ellipsis if clipped, in a string of its own: a slice would keep the whole input alive. */
const clip = (text: string) => {
  const kept = Math.min(text.length, MAX_ERROR_TEXT);
  const units: number[] = [];
  for (let i = 0; i < kept; i++) units.push(text.charCodeAt(i));
  return String.fromCharCode(...units) + (text.length > kept ? "…" : "");
};

/** A zod failure as the format's `invalid` refusal, naming its first issue; its text clipped, whatever the input held. */
export function zodInvalid(error: z.ZodError) {
  const issue = error.issues[0];
  return formatError(
    "invalid",
    clip(issue?.message ?? "invalid"),
    issue?.path.slice(0, 16).map((p) => (typeof p === "number" ? p : clip(String(p)))),
  );
}

/**
 * A record as its canonical line, `JSON.stringify` without the newline:
 * checked against its schema (an exporter's bug throws rather than
 * writing an archive no importer takes), keys in schema order.
 */
export function encodeEntityLine<K extends EntityLineKind>(kind: K, value: unknown): string {
  const parsed = ENTITY_LINE_SCHEMAS[kind].safeParse(value);
  if (!parsed.success) throw new RangeError(`invalid ${kind}: ${parsed.error.issues[0]?.message}`);
  const line = JSON.stringify(parsed.data);
  if (utf8Length(line) + 1 > MAX_LINE_BYTES)
    throw new RangeError(`${kind} line over ${MAX_LINE_BYTES} bytes`);
  return line;
}

/**
 * A line (without its newline) as a record of `kind`, or why not: its size
 * is checked before parsing, and text other than its canonical form is refused.
 */
export function parseEntityLine<K extends EntityLineKind>(
  kind: K,
  line: string,
): ExportParse<EntityLine<K>> {
  const json = parseBoundedJson(line, MAX_LINE_BYTES - 1);
  if (!json.ok) return json;
  const parsed = ENTITY_LINE_SCHEMAS[kind].safeParse(json.value);
  return parsed.success
    ? { ok: true, value: parsed.data as EntityLine<K> }
    : zodInvalid(parsed.error);
}
