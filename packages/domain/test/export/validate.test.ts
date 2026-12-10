import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MAX_LINE_BYTES, MAX_REPORTED_ERRORS, utf8Length } from "../../src/export/format.js";
import type { ExportRepoEntry } from "../../src/export/schema-v1.js";
import {
  RepoArchiveValidator,
  VALIDATION_ORDER,
  type ValidatedFile,
  validationKeysOf,
} from "../../src/export/validate.js";
import * as arb from "./arbitraries.js";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const usr = (n: number) => `usr_${"0".repeat(25)}${CROCKFORD[n]}`;
const A = usr(1);
const B = usr(2);
const STRANGER = usr(9);
const KNOWN = new Set([A, B]);
const oid = (n: number) => n.toString(16).padStart(40, "0");
const T = 1000;
const SEQ = 1000;

const label = (id: number, name: string) => ({
  id,
  name,
  color: "ff0000",
  description: null,
  isDefault: false,
  createdAt: T,
  updatedAt: T,
});
const milestone = (number: number, title: string) => ({
  number,
  title,
  description: null,
  state: "open",
  dueOn: null,
  closedAt: null,
  creator: A,
  createdAt: T,
  updatedAt: T,
});
const meta = { milestone: null, labels: [] as number[], assignees: [] as unknown[] };
const issue = (number: number, over: object = {}) => ({
  number,
  title: "t",
  body: null,
  state: "open",
  stateReason: null,
  duplicateOf: null,
  locked: false,
  lockReason: null,
  authorId: A,
  authorRoot: A,
  authorActChain: [],
  closedAt: null,
  closedBy: null,
  createdAt: T,
  updatedAt: T,
  ...meta,
  ...over,
});
const pull = (number: number, over: object = {}) => ({
  number,
  title: "p",
  body: null,
  state: "open",
  draft: false,
  authorId: A,
  authorRoot: A,
  authorActChain: [],
  baseRef: "refs/heads/main",
  baseSha: oid(1),
  headRef: "refs/heads/f",
  headSha: oid(2),
  head: { kind: "same" },
  headRefDeleted: false,
  maintainerCanModify: true,
  locked: false,
  lockReason: null,
  closedAt: null,
  mergeCommitSha: null,
  mergedBy: null,
  mergedAt: null,
  lastPusher: null,
  lastPushAt: null,
  approvalsAfterReview: null,
  createdAt: T,
  updatedAt: T,
  ...meta,
  ...over,
});
const review = (id: number, number: number, commitSha: string) => ({
  id,
  number,
  reviewerId: B,
  reviewerRoot: B,
  byAgent: false,
  actChain: [],
  state: "APPROVED",
  commitSha,
  body: null,
  submittedAt: T,
  dismissedAt: null,
  dismissedBy: null,
  dismissalMessage: null,
});
const thread = (id: number, number: number, over: object = {}) => ({
  id,
  number,
  commitSha: oid(7),
  mergeBaseSha: oid(1),
  path: "a.ts",
  side: "RIGHT",
  line: 1,
  startLine: null,
  resolvedAt: null,
  resolvedBy: null,
  ...over,
});
const reviewComment = (
  id: number,
  number: number,
  threadId: number,
  inReplyTo: number | null = null,
) => ({
  id,
  number,
  threadId,
  inReplyTo,
  authorId: B,
  authorRoot: B,
  actChain: [],
  body: "c",
  createdAt: T,
  updatedAt: T,
});
const comment = (id: number, number: number) => ({
  id,
  number,
  authorId: A,
  authorRoot: A,
  actChain: [],
  body: "c",
  createdAt: T,
  updatedAt: T,
});
const asset = (id: number, name: string, bytes = 10) => ({
  id,
  name,
  contentType: "text/plain",
  bytes,
  sha256: "0".repeat(64),
  uploader: A,
  createdAt: T,
  updatedAt: T,
});
const release = (id: number, tagName: string, published: boolean, assets: unknown[] = []) => ({
  id,
  tagName,
  name: null,
  body: null,
  draft: !published,
  prerelease: false,
  author: A,
  tagOid: published ? oid(10 + 2 * id) : null,
  commitOid: published ? oid(11 + 2 * id) : null,
  publishedAt: published ? T : null,
  createdAt: T,
  updatedAt: T,
  assets,
});

type Files = Partial<Record<ValidatedFile, unknown[]>>;

/** Every relation and every soft pointer once. */
const full = (): Files => ({
  labels: [label(1, "bug"), label(2, "Feature")],
  milestones: [milestone(1, "v1")],
  issues: [
    issue(1, {
      labels: [1, 7],
      milestone: 5,
      assignees: [{ principal: B, root: A, assignedAt: T }],
    }),
    issue(3, {
      state: "closed",
      stateReason: "duplicate",
      duplicateOf: 4,
      closedAt: T,
      closedBy: A,
    }),
  ],
  issueTombstones: [{ number: 2, deletedAt: T, deletedBy: A }],
  pulls: [
    pull(4, { approvalsAfterReview: 2, mergeCommitSha: oid(9) }),
    pull(5, { headSha: oid(3) }),
  ],
  pullHeads: [
    { number: 4, sha: oid(2) },
    { number: 4, sha: oid(6) },
    { number: 5, sha: oid(3) },
  ],
  reviews: [review(1, 4, oid(6)), review(2, 4, oid(2))],
  reviewThreads: [thread(1, 4)],
  reviewComments: [reviewComment(1, 4, 1), reviewComment(2, 4, 1, 1), reviewComment(3, 4, 1, 999)],
  comments: [comment(1, 1), comment(2, 4)],
  releases: [
    release(1, "v1", true, [asset(1, "a.txt"), asset(2, "B.txt", 5)]),
    release(2, "v2", false, [asset(3, "a.txt")]),
  ],
  missingObjects: [{ oid: oid(7) }],
});

const BASE = fc.sample(arb.repoEntry, { numRuns: 1, seed: 7 })[0] as ExportRepoEntry;

function build(files: Files): { entry: ExportRepoEntry; lines: Record<ValidatedFile, string[]> } {
  const lines = Object.fromEntries(
    VALIDATION_ORDER.map((f) => [f, (files[f] ?? []).map((v) => JSON.stringify(v))]),
  ) as Record<ValidatedFile, string[]>;
  const describe = (f: ValidatedFile, path: string) => ({
    path,
    count: lines[f].length,
    bytes: lines[f].reduce((n, l) => n + utf8Length(l) + 1, 0),
    sha256: "0".repeat(64),
  });
  const assets = (files.releases ?? []).flatMap(
    (r) => (r as { assets: { bytes: number }[] }).assets,
  );
  const entry: ExportRepoEntry = {
    ...BASE,
    sequences: Object.fromEntries(
      Object.keys(BASE.sequences).map((k) => [k, SEQ]),
    ) as ExportRepoEntry["sequences"],
    git: { ...BASE.git, missingObjects: describe("missingObjects", BASE.git.missingObjects.path) },
    files: Object.fromEntries(
      Object.entries(BASE.files).map(([k, d]) => [k, describe(k as ValidatedFile, d.path)]),
    ) as ExportRepoEntry["files"],
    assets: { count: assets.length, bytes: assets.reduce((n, a) => n + a.bytes, 0) },
  };
  return { entry, lines };
}

function run(files: Files, tweak: (e: ExportRepoEntry) => ExportRepoEntry = (e) => e) {
  const built = build(files);
  const entry = tweak(built.entry);
  const v = new RepoArchiveValidator(entry, { hasPrincipal: (id) => KNOWN.has(id) });
  const immediate: string[] = [];
  for (const f of VALIDATION_ORDER)
    for (const l of built.lines[f]) {
      const e = v.add(f, l);
      if (e) immediate.push(`${e.code}:${e.path?.join(".")}`);
    }
  const result = v.finish();
  const errors = result.ok ? [] : result.errors.map((e) => `${e.code}:${e.path?.join(".")}`);
  return { result, errors, immediate, v, entry };
}

const errors = (files: Files, tweak?: (e: ExportRepoEntry) => ExportRepoEntry) =>
  run(files, tweak).errors;

const edit = (change: Files | ((f: Files) => void)): Files => {
  const f = full();
  if (typeof change === "function") change(f);
  else Object.assign(f, change);
  return f;
};

describe("RepoArchiveValidator", () => {
  it("accepts a consistent repository and derives the objects it requires", () => {
    const { result } = run(full());
    expect(result).toEqual({
      ok: true,
      value: {
        // current heads and bases, published releases' tag and commit
        mustHave: [oid(1), oid(2), oid(3), oid(12), oid(13)].sort(),
        // earlier heads, reviewed and threaded commits, merge results; present ones excluded
        historical: [oid(6), oid(7), oid(9)].sort(),
        missing: [oid(7)],
        currentHeads: [oid(2), oid(3)],
      },
    });
  });

  it("lists each current head once, apart from bases and earlier heads, also among those required", () => {
    const { result } = run({
      pulls: [
        pull(1, { baseSha: oid(1), headSha: oid(2) }),
        pull(2, { baseSha: oid(2), headSha: oid(3) }),
        pull(3, { baseSha: oid(1), headSha: oid(3) }),
      ],
      pullHeads: [
        { number: 1, sha: oid(2) },
        { number: 2, sha: oid(1) },
        { number: 2, sha: oid(3) },
        { number: 3, sha: oid(3) },
      ],
    });
    expect(result).toEqual({
      ok: true,
      value: {
        mustHave: [oid(1), oid(2), oid(3)],
        historical: [],
        missing: [],
        currentHeads: [oid(2), oid(3)],
      },
    });
  });

  it("refuses each hard reference that does not resolve to its kind", () => {
    const cases: [Files, string][] = [
      [
        edit({
          issues: [
            issue(1),
            issue(3, { state: "closed", stateReason: "duplicate", duplicateOf: 50, closedAt: T }),
          ],
        }),
        "dangling:issues.1.duplicateOf",
      ],
      [edit({ comments: [comment(1, 2)] }), "dangling:comments.0.number"],
      [edit({ comments: [comment(1, 60)] }), "dangling:comments.0.number"],
      [
        edit({ reviews: [review(1, 1, oid(6)), review(2, 4, oid(2))] }),
        "dangling:reviews.0.number",
      ],
      [edit({ reviewThreads: [thread(1, 3)] }), "dangling:reviewThreads.0.number"],
      [edit({ reviewComments: [reviewComment(1, 1, 1)] }), "dangling:reviewComments.0.number"],
      [
        edit((f) => {
          f.reviewThreads = [thread(1, 5)];
          f.reviewComments = [reviewComment(1, 4, 1)];
        }),
        "dangling:reviewComments.0.threadId",
      ],
      [edit({ reviewComments: [reviewComment(1, 4, 8)] }), "dangling:reviewComments.0.threadId"],
      [
        edit((f) => void f.pullHeads?.unshift({ number: 1, sha: oid(4) })),
        "dangling:pullHeads.0.number",
      ],
      [
        edit({
          pulls: [
            pull(4, { approvalsAfterReview: 2 }),
            pull(5, { headSha: oid(3), approvalsAfterReview: 1 }),
          ],
        }),
        "dangling:pulls.1.approvalsAfterReview",
      ],
      [
        edit({ pulls: [pull(4, { approvalsAfterReview: 50 }), pull(5, { headSha: oid(3) })] }),
        "dangling:pulls.0.approvalsAfterReview",
      ],
      [
        edit({
          issues: [
            issue(1, { authorId: STRANGER }),
            issue(3, { state: "closed", stateReason: "duplicate", duplicateOf: 4, closedAt: T }),
          ],
        }),
        "dangling:issues.0.authorId",
      ],
      [
        edit({
          issues: [issue(1, { assignees: [{ principal: A, root: STRANGER, assignedAt: T }] })],
        }),
        "dangling:issues.0.assignees.0.root",
      ],
      [
        edit({ releases: [release(1, "v1", true, [{ ...asset(1, "a"), uploader: STRANGER }])] }),
        "dangling:releases.0.assets.0.uploader",
      ],
      [
        edit({ issueTombstones: [{ number: 2, deletedAt: T, deletedBy: STRANGER }] }),
        "dangling:issueTombstones.0.deletedBy",
      ],
    ];
    for (const [files, expected] of cases) expect(errors(files), expected).toContain(expected);
  });

  it("keeps soft pointers that dangle, but refuses a reply into another thread", () => {
    expect(errors(full())).toEqual([]);
    expect(
      errors(
        edit((f) => {
          f.reviewThreads = [thread(1, 4), thread(2, 4)];
          f.reviewComments = [reviewComment(1, 4, 1), reviewComment(2, 4, 2, 1)];
        }),
      ),
    ).toContain("inconsistent:reviewComments.1.inReplyTo");
    expect(
      errors(
        edit((f) => {
          f.reviewThreads = [thread(1, 4), thread(2, 4)];
          f.reviewComments = [reviewComment(1, 4, 1, 2), reviewComment(2, 4, 2)];
        }),
      ),
    ).toContain("inconsistent:reviewComments.0.inReplyTo");
    expect(errors(edit({ reviewComments: [reviewComment(1, 4, 1, 1)] }))).toContain(
      "inconsistent:reviewComments.0.inReplyTo",
    );
  });

  it("refuses what the destination keeps unique", () => {
    const cases: [Files, string][] = [
      [edit({ labels: [label(1, "Bug"), label(2, "bUG")] }), "inconsistent:labels.1.name"],
      [
        edit({ milestones: [milestone(1, "v1"), milestone(2, "v1")] }),
        "inconsistent:milestones.1.title",
      ],
      [
        edit({ releases: [release(1, "v1", true), release(2, "v1", false)] }),
        "inconsistent:releases.1.tagName",
      ],
      [
        edit({
          releases: [
            release(1, "v1", true, [asset(1, "a")]),
            release(2, "v2", false, [asset(1, "b")]),
          ],
        }),
        "inconsistent:releases.1.assets.0.id",
      ],
      [
        edit({ releases: [release(1, "v1", true, [asset(1, "A.TXT"), asset(2, "a.txt")])] }),
        "inconsistent:releases.0.assets.1.name",
      ],
      [edit({ pulls: [pull(3), pull(5, { headSha: oid(3) })] }), "inconsistent:pulls.0.number"],
      [
        edit({ issueTombstones: [{ number: 1, deletedAt: T, deletedBy: null }] }),
        "inconsistent:issueTombstones.0.number",
      ],
    ];
    for (const [files, expected] of cases) expect(errors(files), expected).toContain(expected);
    expect(errors(edit({ labels: [label(1, "É"), label(2, "é")] }))).toEqual([]);
    // The title index is binary: case and a lone surrogate each make another title.
    expect(
      errors(
        edit({
          milestones: [
            milestone(1, "v1"),
            milestone(2, "V1"),
            milestone(3, "\uD800"),
            milestone(4, "\uFFFD"),
          ],
        }),
      ),
    ).toEqual([]);
    for (const name of ["\u00e9".repeat(128), "a/b", "..", "a\u202Eb"])
      expect(
        errors(edit({ releases: [release(1, "v1", true, [asset(1, name)])] })),
        name,
      ).toContain("invalid:releases.0.assets.0.name");
    expect(
      errors(
        edit({ releases: [release(1, "v1", true, [asset(1, "e\u0301"), asset(2, "\u00e9")])] }),
      ),
    ).toContain("inconsistent:releases.0.assets.1.name");
    // SQLite's NOCASE stops comparing at a NUL, so the table's unique index takes these as one name.
    expect(errors(edit({ labels: [label(1, "A\u0000x"), label(2, "a\u0000y")] }))).toContain(
      "inconsistent:labels.1.name",
    );
    expect(errors(edit({ labels: [label(1, "a\u0000x"), label(2, "a\u0000xy")] }))).toEqual([]);
    expect(errors(edit({ labels: [label(1, "\uD800"), label(2, "\uFFFD")] }))).toContain(
      "inconsistent:labels.1.name",
    );
    expect(
      errors(
        edit({
          releases: [
            release(1, "v1", true, [asset(1, "a")]),
            release(2, "v2", false, [asset(2, "a")]),
          ],
        }),
      ),
    ).toEqual([]);
  });

  it("refuses keys out of order or repeated", () => {
    const cases: [Files, string][] = [
      [edit({ labels: [label(2, "a"), label(1, "b")] }), "inconsistent:labels.1.id"],
      [edit({ issues: [issue(3), issue(1)] }), "inconsistent:issues.1.number"],
      [edit({ comments: [comment(1, 1), comment(1, 4)] }), "inconsistent:comments.1.id"],
      [edit((f) => void f.pullHeads?.reverse()), "inconsistent:pullHeads.1.number"],
      [
        edit({
          pullHeads: [
            { number: 4, sha: oid(6) },
            { number: 4, sha: oid(2) },
            { number: 5, sha: oid(3) },
          ],
        }),
        "inconsistent:pullHeads.1.sha",
      ],
      [
        edit({ missingObjects: [{ oid: oid(7) }, { oid: oid(7) }] }),
        "inconsistent:missingObjects.1.oid",
      ],
    ];
    for (const [files, expected] of cases) expect(errors(files), expected).toContain(expected);
  });

  it("refuses an id or pointer at or above its sequence", () => {
    const cases: [Files, string][] = [
      [edit({ labels: [label(SEQ, "a")] }), "inconsistent:labels.0.id"],
      [edit({ issues: [issue(1, { labels: [SEQ] })] }), "inconsistent:issues.0.labels.0"],
      [edit({ issues: [issue(1, { milestone: SEQ })] }), "inconsistent:issues.0.milestone"],
      [edit({ issues: [issue(SEQ)] }), "inconsistent:issues.0.number"],
      [
        edit({ reviewComments: [reviewComment(1, 4, 1, SEQ)] }),
        "inconsistent:reviewComments.0.inReplyTo",
      ],
      [
        edit({ releases: [release(1, "v1", true, [asset(SEQ, "a")])] }),
        "inconsistent:releases.0.assets.0.id",
      ],
      [edit({ comments: [comment(SEQ, 1)] }), "inconsistent:comments.0.id"],
    ];
    for (const [files, expected] of cases) expect(errors(files), expected).toContain(expected);
  });

  it("refuses a fork head naming the pull request's own repository", () => {
    const self = { kind: "fork", sourceRepoId: BASE.sourceRepoId };
    const pulls = [
      pull(4, { approvalsAfterReview: 2, mergeCommitSha: oid(9), head: self }),
      pull(5, { headSha: oid(3) }),
    ];
    expect(errors(edit({ pulls }))).toContain("inconsistent:pulls.0.head.sourceRepoId");
  });

  it("holds no more keys than its bound with a release at its asset ceiling", () => {
    const assets = Array.from({ length: 100 }, (_, i) => asset(i + 1, `f${i}`));
    const { result, v, entry } = run({ releases: [release(1, "v1", true, assets)] });
    expect(result).toMatchObject({ ok: true });
    expect(v.retainedKeys).toBeLessThanOrEqual(validationKeysOf(entry));
    // The peak is reached in finish, with the two published objects held in the state and the result.
    expect(v.retainedKeys).toBe(validationKeysOf(entry));
  });

  it("holds no more keys than its bound with reviewed history and a full release", () => {
    const files: Files = {
      pulls: [pull(1)],
      pullHeads: [{ number: 1, sha: oid(2) }],
      reviews: Array.from({ length: 10 }, (_, i) => review(i + 1, 1, oid(100 + i))),
      releases: [
        release(
          1,
          "v1",
          true,
          Array.from({ length: 100 }, (_, i) => asset(i + 1, `f${i}`)),
        ),
      ],
    };
    const { result, v, entry } = run(files);
    expect(validationKeysOf(entry)).toBe(238);
    expect(result).toMatchObject({ ok: true });
    // State 218 (100 asset ids, 100 asset names, 4 current objects, 11 in the history set including
    // the current head, a pull, a tag, the last key), then the result: 4 required, 10 historical
    // and the current head again.
    expect(v.retainedKeys).toBe(233);
  });

  it("refuses a pull request whose head is not among its heads", () => {
    expect(errors(edit((f) => void f.pullHeads?.pop()))).toContain("inconsistent:pulls.1.headSha");
  });

  it("does not scan a line past the count or over the line cap", () => {
    const charCodeAt = String.prototype.charCodeAt;
    for (const [count, line, most] of [
      [0, "x".repeat(1000), 0],
      [1, "x".repeat(MAX_LINE_BYTES), MAX_LINE_BYTES - 1],
    ] as const) {
      const { entry } = build({});
      const v = new RepoArchiveValidator(
        { ...entry, files: { ...entry.files, labels: { ...entry.files.labels, count } } },
        { hasPrincipal: () => true },
      );
      let reads = 0;
      String.prototype.charCodeAt = function (this: string, index: number) {
        reads++;
        return charCodeAt.call(this, index);
      };
      let error: ReturnType<RepoArchiveValidator["add"]>;
      try {
        error = v.add("labels", line);
      } finally {
        String.prototype.charCodeAt = charCodeAt;
      }
      expect(reads).toBeLessThanOrEqual(most);
      expect(error).toMatchObject({ code: count === 0 ? "inconsistent" : "too_large" });
    }
  });

  it("reports bytes it did not measure only when even their lower bound disagrees", () => {
    const long = "\u00e9".repeat(MAX_LINE_BYTES);
    const withLabels = (count: number, bytes: number) => {
      const { entry } = build({});
      const v = new RepoArchiveValidator(
        { ...entry, files: { ...entry.files, labels: { ...entry.files.labels, count, bytes } } },
        { hasPrincipal: () => true },
      );
      return v;
    };
    const errorsOf = (v: RepoArchiveValidator) => {
      const result = v.finish();
      return result.ok ? [] : result.errors.map((e) => `${e.code}:${e.path?.join(".")}`);
    };
    const exact = withLabels(1, utf8Length(long) + 1);
    exact.add("labels", long);
    expect(errorsOf(exact)).toEqual(["too_large:labels.0"]);
    const under = withLabels(1, 1);
    under.add("labels", long);
    const result = under.finish();
    expect(result.ok ? [] : result.errors).toContainEqual(
      expect.objectContaining({
        message: `at least ${MAX_LINE_BYTES + 1} bytes`,
        path: ["files", "labels", "bytes"],
      }),
    );
    const line = JSON.stringify(label(1, "a"));
    for (const declaredBytes of [1, 2].map((n) => n * (utf8Length(line) + 1))) {
      const extra = withLabels(1, declaredBytes);
      extra.add("labels", line);
      extra.add("labels", line);
      expect(errorsOf(extra)).toEqual(["inconsistent:labels.1", "inconsistent:files.labels.count"]);
    }
  });

  it("refuses a stream past its declared count at once, and counts or totals that disagree", () => {
    const short = run(full(), (e) => ({
      ...e,
      files: { ...e.files, issues: { ...e.files.issues, count: 1 } },
    }));
    expect(short.immediate).toContain("inconsistent:issues.1");
    const long = errors(full(), (e) => ({
      ...e,
      files: { ...e.files, comments: { ...e.files.comments, count: 3 } },
    }));
    expect(long).toContain("inconsistent:files.comments.count");
    expect(
      errors(full(), (e) => ({
        ...e,
        files: { ...e.files, labels: { ...e.files.labels, bytes: 1 } },
      })),
    ).toContain("inconsistent:files.labels.bytes");
    expect(
      errors(full(), (e) => ({
        ...e,
        git: { ...e.git, missingObjects: { ...e.git.missingObjects, count: 0 } },
      })),
    ).toContain("inconsistent:git.missingObjects.count");
    expect(errors(full(), (e) => ({ ...e, assets: { ...e.assets, bytes: 0 } }))).toContain(
      "inconsistent:assets.bytes",
    );
    const fewer = run(full(), (e) => ({ ...e, assets: { ...e.assets, count: 1 } }));
    expect(fewer.immediate).toContain("inconsistent:releases.0.assets.1");
    expect(fewer.v.retainedKeys).toBeLessThanOrEqual(validationKeysOf(fewer.entry));
  });

  it("refuses a file fed after a later one, and lines that are not records", () => {
    const { entry, lines } = build(full());
    const v = new RepoArchiveValidator(entry, { hasPrincipal: (id) => KNOWN.has(id) });
    for (const l of lines.issues) v.add("issues", l);
    expect(v.add("labels", lines.labels[0] as string)).toMatchObject({
      code: "inconsistent",
      path: ["labels"],
    });

    const w = new RepoArchiveValidator(entry, { hasPrincipal: () => true });
    expect(w.add("labels", "{")).toMatchObject({ code: "invalid", path: ["labels", 0] });
    expect(w.add("labels", JSON.stringify({ ...label(1, "a"), extra: 1 }))).toMatchObject({
      code: "invalid",
      path: ["labels", 1],
    });
  });

  it("stops collecting errors at its cap", () => {
    const many = Array.from({ length: 300 }, (_, i) => issue(i + 1, { authorId: STRANGER }));
    const { result } = run({ issues: many });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors).toHaveLength(MAX_REPORTED_ERRORS);
  });

  it("holds no more keys than validationKeysOf allows, at any size", () => {
    const sized = fc.record({
      labels: fc.integer({ min: 0, max: 6 }),
      issues: fc.integer({ min: 0, max: 6 }),
      pulls: fc.integer({ min: 0, max: 6 }),
      heads: fc.integer({ min: 1, max: 4 }),
      reviews: fc.integer({ min: 0, max: 4 }),
      threads: fc.integer({ min: 0, max: 3 }),
      replies: fc.integer({ min: 0, max: 4 }),
      releases: fc.integer({ min: 0, max: 4 }),
      assets: fc.integer({ min: 0, max: 5 }),
    });
    fc.assert(
      fc.property(sized, (n) => {
        const pr = (i: number) => n.issues + i + 1;
        const files: Files = {
          labels: Array.from({ length: n.labels }, (_, i) => label(i + 1, `l${i}`)),
          milestones: [milestone(1, "m")],
          issues: Array.from({ length: n.issues }, (_, i) =>
            i === 0 && n.pulls > 0
              ? issue(1, {
                  state: "closed",
                  stateReason: "duplicate",
                  duplicateOf: pr(0),
                  closedAt: T,
                })
              : issue(i + 1),
          ),
          pulls: Array.from({ length: n.pulls }, (_, i) =>
            pull(pr(i), {
              headSha: oid(1000 + i * 10 + n.heads - 1),
              mergeCommitSha: oid(5000 + i),
              approvalsAfterReview: n.reviews > 0 ? i * n.reviews + 1 : null,
            }),
          ),
          pullHeads: Array.from({ length: n.pulls }, (_, i) =>
            Array.from({ length: n.heads }, (_, h) => ({
              number: pr(i),
              sha: oid(1000 + i * 10 + h),
            })),
          ).flat(),
          reviews: Array.from({ length: n.pulls }, (_, i) =>
            Array.from({ length: n.reviews }, (_, r) =>
              review(i * n.reviews + r + 1, pr(i), oid(7000 + r)),
            ),
          ).flat(),
          reviewThreads: Array.from({ length: n.pulls }, (_, i) =>
            Array.from({ length: n.threads }, (_, t) =>
              thread(i * n.threads + t + 1, pr(i), { commitSha: oid(8000 + t) }),
            ),
          ).flat(),
          reviewComments: Array.from({ length: n.pulls * n.threads }, (_, t) =>
            Array.from({ length: n.replies }, (_, r) =>
              reviewComment(
                t * n.replies + r + 1,
                pr(Math.floor(t / n.threads)),
                t + 1,
                // the first replies forward to a later comment of its thread, the rest to the first
                r === 0 ? (n.replies > 1 ? t * n.replies + 2 : null) : t * n.replies + 1,
              ),
            ),
          ).flat(),
          comments: Array.from({ length: n.issues }, (_, i) => comment(i + 1, i + 1)),
          releases: Array.from({ length: n.releases }, (_, i) =>
            release(
              i + 1,
              `v${i}`,
              i % 2 === 0,
              Array.from({ length: n.assets }, (_, a) => asset(i * n.assets + a + 1, `f${a}`)),
            ),
          ),
          missingObjects: [],
        };
        const { result, v, entry } = run(files);
        expect(result).toMatchObject({ ok: true });
        expect(v.retainedKeys).toBeLessThanOrEqual(validationKeysOf(entry));
      }),
      { numRuns: 60 },
    );
  });
});

describe("RepoArchiveValidator peak", () => {
  // Mostly fresh ids, so the history set nears its bound; the rest repeat a current or earlier object.
  const choice = fc.oneof(
    { arbitrary: fc.constant("new"), weight: 6 },
    { arbitrary: fc.constantFrom("head", "base", "earlier"), weight: 1 },
  );
  const pullShape = fc.record({
    heads: fc.integer({ min: 1, max: 4 }),
    reviews: fc.array(choice, { maxLength: 10 }),
    threads: fc.array(fc.record({ commit: choice, base: fc.constantFrom("none", "new", "base") }), {
      maxLength: 3,
    }),
    merge: fc.constantFrom("none", "new", "head"),
  });
  const releaseShape = fc.record({
    published: fc.boolean(),
    assets: fc.oneof(fc.constant(100), fc.integer({ min: 0, max: 100 })),
  });
  const shape = fc.record({
    pulls: fc.array(pullShape, { maxLength: 3 }),
    releases: fc.array(releaseShape, { maxLength: 2 }),
    missing: fc.integer({ min: 0, max: 3 }),
  });

  it("never holds more keys than validationKeysOf, with distinct and repeated history", () => {
    fc.assert(
      fc.property(shape, (n) => {
        let reviewId = 0;
        let threadId = 0;
        let assetId = 0;
        const files: Files = { pulls: [], pullHeads: [], reviews: [], reviewThreads: [] };
        n.pulls.forEach((s, i) => {
          const number = i + 1;
          const heads = Array.from({ length: s.heads }, (_, h) => oid(1000 + i * 10 + h));
          const headSha = heads[heads.length - 1] as string;
          const pick = (c: string, fresh: number) =>
            c === "new"
              ? oid(fresh)
              : c === "head"
                ? headSha
                : c === "base"
                  ? oid(1)
                  : oid(1000 + i * 10);
          files.pulls?.push(
            pull(number, {
              baseSha: oid(1),
              headSha,
              mergeCommitSha:
                s.merge === "none" ? null : s.merge === "head" ? headSha : oid(5000 + i),
            }),
          );
          for (const sha of heads) files.pullHeads?.push({ number, sha });
          for (const c of s.reviews) {
            reviewId++;
            files.reviews?.push(review(reviewId, number, pick(c, 20_000 + reviewId)));
          }
          for (const t of s.threads) {
            threadId++;
            files.reviewThreads?.push(
              thread(threadId, number, {
                commitSha: pick(t.commit, 30_000 + threadId),
                mergeBaseSha:
                  t.base === "none" ? null : t.base === "base" ? oid(1) : oid(40_000 + threadId),
              }),
            );
          }
        });
        files.releases = n.releases.map((r, i) =>
          release(
            i + 1,
            `v${i}`,
            r.published,
            Array.from({ length: r.assets }, (_, a) => asset(++assetId, `f${a}`)),
          ),
        );
        files.missingObjects = Array.from({ length: n.missing }, (_, m) => ({
          oid: oid(90_000 + m),
        }));
        const { result, v, entry } = run(files);
        expect(result).toMatchObject({ ok: true });
        expect(v.retainedKeys).toBeLessThanOrEqual(validationKeysOf(entry));
      }),
      { numRuns: 200 },
    );
  });
});

describe("validationKeysOf", () => {
  it("grows with every declared count whose lines it holds keys for, and nothing else", () => {
    const { entry } = build(full());
    const base = validationKeysOf(entry);
    const more = (f: keyof ExportRepoEntry["files"]) =>
      validationKeysOf({
        ...entry,
        files: { ...entry.files, [f]: { ...entry.files[f], count: entry.files[f].count + 1 } },
      });
    for (const f of Object.keys(entry.files) as (keyof ExportRepoEntry["files"])[])
      if (f === "comments") expect(more(f), f).toBe(base);
      else expect(more(f), f).toBeGreaterThan(base);
    const missing = { ...entry.git.missingObjects, count: entry.git.missingObjects.count + 1 };
    expect(
      validationKeysOf({ ...entry, git: { ...entry.git, missingObjects: missing } }),
    ).toBeGreaterThan(base);
    expect(
      validationKeysOf({ ...entry, assets: { ...entry.assets, count: entry.assets.count + 1 } }),
    ).toBeGreaterThan(base);
    expect(validationKeysOf({ ...entry, measures: { ...entry.measures, packBytes: 1 } })).toBe(
      base,
    );
  });

  it("stays a safe integer at the largest declared counts", () => {
    const { entry } = build(full());
    const huge = {
      ...entry,
      files: Object.fromEntries(
        Object.entries(entry.files).map(([k, d]) => [k, { ...d, count: 10_000_000 }]),
      ) as ExportRepoEntry["files"],
      assets: { count: Number.MAX_SAFE_INTEGER, bytes: 0 },
    };
    expect(Number.isSafeInteger(validationKeysOf(huge))).toBe(true);
  });
});
