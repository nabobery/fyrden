import fc from "fast-check";
import { externalAuthorId } from "../../src/export/id-map.js";

/*
 * Values of every exported kind, within the schemas' bounds. Strings use
 * every code unit, lone surrogates and control characters included: what
 * storage may hold and JSON must carry.
 */

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const ulidBody = fc.string({
  unit: fc.constantFrom(...CROCKFORD),
  minLength: 26,
  maxLength: 26,
});
export const repoId = ulidBody.map((b) => `rep_${b}`);
export const orgId = ulidBody.map((b) => `org_${b}`);
export const principalId = fc
  .tuple(fc.constantFrom("usr", "org", "agt", "ins"), ulidBody)
  .map(([p, b]) => `${p}_${b}`);
export const actorId = fc.oneof(
  principalId,
  principalId.map((id) => externalAuthorId({ system: "fyrden", id })),
  fc
    .bigInt({ min: 1n, max: 10n ** 20n - 1n })
    .map((n) => externalAuthorId({ system: "github", id: String(n) })),
);
export const sha = fc.string({
  unit: fc.constantFrom(..."0123456789abcdef"),
  minLength: 40,
  maxLength: 40,
});
export const sha256 = fc.string({
  unit: fc.constantFrom(..."0123456789abcdef"),
  minLength: 64,
  maxLength: 64,
});
export const text = (maxLength: number) =>
  fc.string({
    unit: fc.integer({ min: 0, max: 0xffff }).map((n) => String.fromCharCode(n)),
    maxLength,
  });
export const time = fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER });
export const id = fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER });
const nullable = <T>(a: fc.Arbitrary<T>) => fc.option(a, { nil: null });
const actChain = fc.array(actorId, { maxLength: 16 });
const lockReason = nullable(fc.constantFrom("off-topic", "too heated", "resolved", "spam"));
const meta = {
  milestone: nullable(id),
  labels: fc.uniqueArray(id, { maxLength: 30 }),
  assignees: fc.uniqueArray(fc.record({ principal: actorId, root: actorId, assignedAt: time }), {
    maxLength: 10,
    selector: (a) => a.principal,
  }),
};

export const issue = fc
  .record({
    number: id,
    title: text(1024),
    body: nullable(text(200)),
    open: fc.boolean(),
    reason: fc.constantFrom("completed", "not_planned", "duplicate", "reopened", null),
    duplicateOf: id,
    locked: fc.boolean(),
    lockReason,
    authorId: actorId,
    authorRoot: actorId,
    authorActChain: actChain,
    closedAt: time,
    closedBy: nullable(actorId),
    createdAt: time,
    updatedAt: time,
    ...meta,
  })
  .map(({ open, reason, duplicateOf, closedAt, ...rest }) => {
    const stateReason = open ? (reason === "reopened" ? reason : null) : reason;
    return {
      number: rest.number,
      title: rest.title,
      body: rest.body,
      state: open ? ("open" as const) : ("closed" as const),
      stateReason,
      duplicateOf: !open && stateReason === "duplicate" ? duplicateOf : null,
      locked: rest.locked,
      lockReason: rest.lockReason,
      authorId: rest.authorId,
      authorRoot: rest.authorRoot,
      authorActChain: rest.authorActChain,
      closedAt: open ? null : closedAt,
      closedBy: rest.closedBy,
      createdAt: rest.createdAt,
      updatedAt: rest.updatedAt,
      milestone: rest.milestone,
      labels: rest.labels,
      assignees: rest.assignees,
    };
  });

export const issueTombstone = fc.record({
  number: id,
  deletedAt: time,
  deletedBy: nullable(actorId),
});

export const pull = fc.record({
  number: id,
  title: text(1024),
  body: nullable(text(200)),
  state: fc.constantFrom("open", "closed", "merged"),
  draft: fc.boolean(),
  authorId: actorId,
  authorRoot: actorId,
  authorActChain: actChain,
  baseRef: text(1024).filter((s) => s.length > 0),
  baseSha: sha,
  headRef: text(1024).filter((s) => s.length > 0),
  headSha: sha,
  head: fc.oneof(
    fc.constant({ kind: "same" as const }),
    repoId.map((sourceRepoId) => ({ kind: "fork" as const, sourceRepoId })),
  ),
  headRefDeleted: fc.boolean(),
  maintainerCanModify: fc.boolean(),
  locked: fc.boolean(),
  lockReason,
  closedAt: nullable(time),
  mergeCommitSha: nullable(sha),
  mergedBy: nullable(actorId),
  mergedAt: nullable(time),
  lastPusher: nullable(actorId),
  lastPushAt: nullable(time),
  approvalsAfterReview: nullable(id),
  createdAt: time,
  updatedAt: time,
  ...meta,
});

export const pullHead = fc.record({ number: id, sha });

export const comment = fc.record({
  id,
  number: id,
  authorId: actorId,
  authorRoot: actorId,
  actChain,
  body: text(200),
  createdAt: time,
  updatedAt: time,
});

export const review = fc.record({
  id,
  number: id,
  reviewerId: actorId,
  reviewerRoot: actorId,
  byAgent: fc.boolean(),
  actChain,
  state: fc.constantFrom("APPROVED", "CHANGES_REQUESTED", "COMMENTED"),
  commitSha: sha,
  body: nullable(text(200)),
  submittedAt: time,
  dismissedAt: nullable(time),
  dismissedBy: nullable(actorId),
  dismissalMessage: nullable(text(200)),
});

export const reviewThread = fc.record({
  id,
  number: id,
  commitSha: sha,
  mergeBaseSha: nullable(sha),
  path: text(4096),
  side: fc.constantFrom("LEFT", "RIGHT"),
  line: fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
  startLine: nullable(fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER })),
  resolvedAt: nullable(time),
  resolvedBy: nullable(actorId),
});

export const reviewComment = fc.record({
  id,
  number: id,
  threadId: id,
  inReplyTo: nullable(id),
  authorId: actorId,
  authorRoot: actorId,
  actChain,
  body: text(200),
  createdAt: time,
  updatedAt: time,
});

export const labelColourUnit = fc
  .oneof(fc.integer({ min: 1, max: 0xd7ff }), fc.integer({ min: 0xe000, max: 0x10ffff }))
  .map((n) => String.fromCodePoint(n));

export const label = fc.record({
  id,
  name: text(255),
  // Six code points, as SQLite's length() and zod count them.
  // Six code points before any NUL, as the table's length() check counts; any tail after a NUL.
  color: fc
    .tuple(
      fc.string({
        unit: labelColourUnit,
        minLength: 6,
        maxLength: 6,
      }),
      fc.option(text(20), { nil: "" }),
    )
    .map(([head, tail]) => (tail === "" ? head : `${head}\u0000${tail}`)),
  description: nullable(text(1024)),
  isDefault: fc.boolean(),
  createdAt: time,
  updatedAt: time,
});

export const milestone = fc
  .record({
    number: id,
    title: text(1024),
    description: nullable(text(200)),
    open: fc.boolean(),
    dueOn: nullable(time),
    closedAt: time,
    creator: actorId,
    createdAt: time,
    updatedAt: time,
  })
  .map(({ open, closedAt, ...rest }) => ({
    number: rest.number,
    title: rest.title,
    description: rest.description,
    state: open ? ("open" as const) : ("closed" as const),
    dueOn: rest.dueOn,
    closedAt: open ? null : closedAt,
    creator: rest.creator,
    createdAt: rest.createdAt,
    updatedAt: rest.updatedAt,
  }));

export const asset = fc.record({
  id,
  name: text(255),
  contentType: text(255),
  bytes: fc.integer({ min: 0, max: 2 ** 43 }),
  sha256,
  uploader: actorId,
  createdAt: time,
  updatedAt: time,
});

export const release = fc
  .record({
    id,
    tagName: text(1024),
    name: nullable(text(1024)),
    body: nullable(text(200)),
    draft: fc.boolean(),
    prerelease: fc.boolean(),
    author: actorId,
    tagOid: sha,
    commitOid: sha,
    publishedAt: time,
    createdAt: time,
    updatedAt: time,
    assets: fc.array(asset, { maxLength: 3 }),
  })
  .map(({ draft, tagOid, commitOid, publishedAt, ...rest }) => ({
    id: rest.id,
    tagName: rest.tagName,
    name: rest.name,
    body: rest.body,
    draft,
    prerelease: rest.prerelease,
    author: rest.author,
    tagOid: draft ? null : tagOid,
    commitOid: draft ? null : commitOid,
    publishedAt: draft ? null : publishedAt,
    createdAt: rest.createdAt,
    updatedAt: rest.updatedAt,
    assets: rest.assets,
  }));

const handle = fc.string({
  unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789-"),
  minLength: 1,
  maxLength: 39,
});
export const principal = fc.oneof(
  principalId.chain((pid) =>
    fc.record({
      kind: fc.constant("principal" as const),
      id: fc.constant(pid),
      type: fc.constant(
        ({ usr: "user", org: "org", agt: "agent", ins: "installation" } as const)[
          pid.slice(0, 3) as "usr" | "org" | "agt" | "ins"
        ],
      ),
      handle: pid.startsWith("ins_") ? fc.constant(null) : nullable(handle),
    }),
  ),
  fc
    .oneof(
      principalId.map((sourceId) => ({ system: "fyrden" as const, sourceId })),
      fc
        .bigInt({ min: 1n, max: 10n ** 20n - 1n })
        .map((n) => ({ system: "github" as const, sourceId: String(n) })),
    )
    .chain(({ system, sourceId }) =>
      fc.record({
        kind: fc.constant("external" as const),
        id: fc
          .option(fc.integer({ min: 1, max: 9_999_999 }), { nil: null })
          .map((k) => `${externalAuthorId({ system, id: sourceId })}${k === null ? "" : `_${k}`}`),
        system: fc.constant(system),
        sourceId: fc.constant(sourceId),
        login: nullable(text(64)),
      }),
    ),
);

export const missingObject = fc.record({ oid: sha });

const count = fc.integer({ min: 0, max: 10_000_000 });
const bytes = fc.integer({ min: 0, max: 2 ** 43 });
const descriptor = (path: string) => fc.record({ path: fc.constant(path), count, bytes, sha256 });
const ENTITY_FILES = {
  issues: "issues.jsonl",
  issueTombstones: "issue-tombstones.jsonl",
  pulls: "pulls.jsonl",
  pullHeads: "pull-heads.jsonl",
  comments: "comments.jsonl",
  reviews: "reviews.jsonl",
  reviewThreads: "review-threads.jsonl",
  reviewComments: "review-comments.jsonl",
  labels: "labels.jsonl",
  milestones: "milestones.jsonl",
  releases: "releases.jsonl",
} as const;
const REPO_REASON_CODES = [
  "pack_bytes",
  "header_bytes",
  "declared_objects",
  "header_entries",
  "validation_keys",
] as const;
const quantity = fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER });

export const repoEntry = repoId.chain((sourceRepoId) => {
  const dir = `repos/${sourceRepoId}`;
  const files = Object.fromEntries(
    Object.entries(ENTITY_FILES).map(([k, f]) => [k, descriptor(`${dir}/${f}`)]),
  ) as { [K in keyof typeof ENTITY_FILES]: ReturnType<typeof descriptor> };
  const git = fc.oneof(
    fc
      .record({
        state: fc.constant("bundle" as const),
        bundle: fc.record({ path: fc.constant(`${dir}/repo.bundle`), bytes, sha256 }),
        head: fc.constantFrom("branch" as const, "unborn" as const, "none" as const),
        refs: count,
        syntheticPrefix: fc.constantFrom("refs/fyrden-export/", "refs/fyrden-export-3/"),
        syntheticRefs: count,
        missingObjects: descriptor(`${dir}/missing-objects.jsonl`),
      })
      .map((g) => (g.head === "branch" && g.refs === 0 ? { ...g, refs: 1 } : g)),
    fc.record({
      state: fc.constant("empty" as const),
      bundle: fc.constant(null),
      head: fc.constantFrom("unborn" as const, "none" as const),
      refs: fc.constant(0),
      syntheticPrefix: fc.constant("refs/fyrden-export/"),
      syntheticRefs: fc.constant(0),
      missingObjects: descriptor(`${dir}/missing-objects.jsonl`),
    }),
  );
  return fc
    .record({
      sourceRepoId: fc.constant(sourceRepoId),
      repo: fc.record({
        name: text(255),
        visibility: fc.constantFrom("public" as const, "internal" as const, "private" as const),
        description: nullable(text(1024)),
        defaultBranch: nullable(text(1000).map((s) => `refs/heads/${s}`)),
        pushedAt: nullable(time),
        createdAt: time,
      }),
      sequences: fc.record({
        number: id,
        label: id,
        milestone: id,
        comment: id,
        review: id,
        thread: id,
        reviewComment: id,
        release: id,
        asset: id,
      }),
      consistency: fc.record({
        epochGen: quantity,
        ownerGen: quantity,
        sourceSeq: quantity,
        refsVersion: quantity,
      }),
      git,
      files: fc.record(files),
      assets: fc.record({ count, bytes }),
      measures: fc.record({
        packBytes: quantity,
        declaredObjects: quantity,
        headerEntries: quantity,
        headerBytes: quantity,
        validationKeys: quantity,
        estimatedRowsWritten: quantity,
      }),
      eligibility: fc
        .uniqueArray(fc.constantFrom("free", "paid", "business"), { maxLength: 3 })
        .chain((plans) =>
          fc.tuple(
            ...plans.map((plan) =>
              fc.record({
                plan: fc.constant(plan),
                reasons: fc
                  .subarray([...REPO_REASON_CODES])
                  .chain((codes) =>
                    fc.tuple(
                      ...codes.map((code) =>
                        fc.record({ code: fc.constant(code), measured: quantity, limit: quantity }),
                      ),
                    ),
                  ),
              }),
            ),
          ),
        ),
    })
    .map((entry) => ({
      ...entry,
      repo: {
        ...entry.repo,
        defaultBranch:
          entry.git.head === "none" ? null : (entry.repo.defaultBranch ?? "refs/heads/main"),
      },
    }));
});
