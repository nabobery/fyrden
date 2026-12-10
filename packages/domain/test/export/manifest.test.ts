import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type ImportLimits,
  recordEligibility,
  recordRepoReasons,
} from "../../src/export/eligibility.js";
import {
  ENTITY_FILES,
  type EntityFile,
  exportPaths,
  MAX_MANIFEST_BYTES,
} from "../../src/export/format.js";
import {
  ArchiveEntriesCheck,
  type ExportManifest,
  encodeManifest,
  parseManifest,
} from "../../src/export/manifest.js";
import { type ExportRepoEntry, parseEntityLine } from "../../src/export/schema-v1.js";
import { validationKeysOf } from "../../src/export/validate.js";
import * as arb from "./arbitraries.js";

const LIMITS: ImportLimits = {
  plan: "free",
  maxPackBytesPerRepo: 1000,
  maxDeclaredObjectsPerRepo: 100,
  maxHeaderEntriesPerRepo: 10,
  maxHeaderBytesPerRepo: 500,
  maxValidationKeysPerRepo: 700,
  maxRowsWritten: 50,
};

const quantity = fc.integer({ min: 0, max: 2 ** 40 });
const recordedPlan = fc
  .record({
    plan: fc.constantFrom("free", "paid", "business"),
    limits: fc.record({
      maxPackBytesPerRepo: quantity,
      maxDeclaredObjectsPerRepo: quantity,
      maxHeaderEntriesPerRepo: quantity,
      maxHeaderBytesPerRepo: quantity,
      maxValidationKeysPerRepo: quantity,
      maxRowsWritten: quantity,
    }),
    reposWithReasons: fc.integer({ min: 0, max: 100_000 }),
    measured: quantity,
  })
  .map(({ plan, limits, reposWithReasons, measured }) => {
    const over = measured > limits.maxRowsWritten;
    return {
      plan,
      limits,
      eligible: reposWithReasons === 0 && !over,
      reposWithReasons,
      rowsWritten: { measured, limit: limits.maxRowsWritten, over },
    };
  });

const manifest: fc.Arbitrary<ExportManifest> = fc.record({
  format: fc.record({
    name: fc.constant("fyrden-export" as const),
    major: fc.constant(1 as const),
    minor: fc.constant(0),
  }),
  producer: fc.record({ release: arb.text(64) }),
  source: fc.record({
    deploymentId: arb.text(255),
    orgId: arb.orgId,
    orgHandle: arb.text(64),
  }),
  createdAt: arb.time,
  principals: fc.record({
    path: fc.constant("principals.jsonl"),
    count: fc.integer({ min: 0, max: 1_000_000 }),
    bytes: quantity,
    sha256: arb.sha256,
  }),
  repos: fc.record({
    path: fc.constant("repos.jsonl"),
    count: fc.integer({ min: 0, max: 100_000 }),
    bytes: quantity,
    sha256: arb.sha256,
  }),
  totals: fc.record({
    packBytes: quantity,
    declaredObjects: quantity,
    estimatedRowsWritten: quantity,
    assets: quantity,
    assetBytes: quantity,
  }),
  eligibility: fc.uniqueArray(recordedPlan, {
    minLength: 1,
    maxLength: 8,
    selector: (p) => p.plan,
  }),
});

const valid = fc.sample(manifest, 1)[0] as ExportManifest;
const text = (value: unknown) => JSON.stringify(value);

describe("manifest", () => {
  it("round-trips", () => {
    fc.assert(
      fc.property(manifest, (m) => {
        const encoded = encodeManifest(m);
        expect(parseManifest(encoded)).toEqual({ ok: true, value: m });
      }),
      { numRuns: 100 },
    );
  });

  it("stays within its cap at its largest", () => {
    const largest: ExportManifest = {
      ...valid,
      producer: { release: "\u0001".repeat(64) },
      source: {
        deploymentId: "\u0001".repeat(255),
        orgId: valid.source.orgId,
        orgHandle: "\u0001".repeat(64),
      },
      eligibility: Array.from({ length: 8 }, (_, i) => ({
        plan: `${"\u0001".repeat(31)}${i}`,
        limits: {
          maxPackBytesPerRepo: Number.MAX_SAFE_INTEGER,
          maxDeclaredObjectsPerRepo: Number.MAX_SAFE_INTEGER,
          maxHeaderEntriesPerRepo: Number.MAX_SAFE_INTEGER,
          maxHeaderBytesPerRepo: Number.MAX_SAFE_INTEGER,
          maxValidationKeysPerRepo: Number.MAX_SAFE_INTEGER,
          maxRowsWritten: Number.MAX_SAFE_INTEGER,
        },
        eligible: false,
        reposWithReasons: 100_000,
        rowsWritten: {
          measured: Number.MAX_SAFE_INTEGER,
          limit: Number.MAX_SAFE_INTEGER,
          over: false,
        },
      })),
    };
    expect(encodeManifest(largest).length).toBeLessThan(MAX_MANIFEST_BYTES);
  });

  it("refuses another major version and a newer minor, naming the version", () => {
    expect(parseManifest(text({ ...valid, format: { ...valid.format, major: 2 } }))).toMatchObject({
      ok: false,
      error: { code: "unsupported_version" },
    });
    expect(parseManifest(text({ ...valid, format: { ...valid.format, minor: 1 } }))).toMatchObject({
      ok: false,
      error: { code: "unsupported_version" },
    });
  });

  it("names another major unsupported whatever its minor, and refuses a bad minor of this one", () => {
    const name = valid.format.name;
    for (const format of [
      { name, major: 2 },
      { name, major: 2, minor: "0" },
      { name, major: 2, minor: -1 },
      { name, major: Number.MAX_SAFE_INTEGER, minor: 0 },
    ])
      expect(parseManifest(text({ ...valid, format })), JSON.stringify(format)).toMatchObject({
        ok: false,
        error: { code: "unsupported_version" },
      });
    for (const format of [
      { name, major: 1 },
      { name, major: 1, minor: "0" },
      { name, major: "2", minor: 0 },
      { name, major: Number.MAX_SAFE_INTEGER + 1, minor: 0 },
    ])
      expect(parseManifest(text({ ...valid, format })), JSON.stringify(format)).toMatchObject({
        ok: false,
        error: { code: "invalid" },
      });
  });

  it("refuses what is not an export", () => {
    for (const value of [{}, [], null, 3, { format: { name: "other", major: 1, minor: 0 } }])
      expect(parseManifest(text(value))).toMatchObject({
        ok: false,
        error: { code: "not_an_export" },
      });
    expect(parseManifest("{")).toMatchObject({ ok: false, error: { code: "invalid" } });
    const withRatio = (format: object) =>
      `${JSON.stringify({ ...valid, format }).slice(0, -1)},"ratio":1.00}`;
    expect(parseManifest(withRatio({ ...valid.format, major: 2 }))).toMatchObject({
      ok: false,
      error: { code: "unsupported_version" },
    });
    expect(parseManifest(withRatio({ name: "other" }))).toMatchObject({
      ok: false,
      error: { code: "not_an_export" },
    });
    expect(parseManifest(withRatio(valid.format))).toMatchObject({
      ok: false,
      error: { code: "invalid", message: expect.stringContaining("canonical") },
    });
    const pretty = (format: object) => JSON.stringify({ ...valid, format }, null, 2);
    expect(parseManifest(pretty({ ...valid.format, major: 2 }))).toMatchObject({
      ok: false,
      error: { code: "unsupported_version" },
    });
    expect(parseManifest(pretty(valid.format))).toMatchObject({
      ok: false,
      error: { code: "invalid", message: expect.stringContaining("canonical") },
    });
    const v2 = text({ ...valid, format: { ...valid.format, major: 2 } });
    const stringify = JSON.stringify;
    JSON.stringify = (() => {
      throw new RangeError("Maximum call stack size exceeded");
    }) as typeof JSON.stringify;
    try {
      expect(parseManifest(v2)).toMatchObject({
        ok: false,
        error: { code: "unsupported_version" },
      });
    } finally {
      JSON.stringify = stringify;
    }
    const encoded = encodeManifest(valid);
    expect(
      parseManifest(`${encoded.slice(0, -1)},"producer":${JSON.stringify(valid.producer)}}`),
    ).toMatchObject({
      ok: false,
      error: { code: "invalid", message: expect.stringContaining("canonical") },
    });
  });

  it("refuses text over its cap before parsing it", () => {
    const parse = JSON.parse;
    let parsed = false;
    JSON.parse = ((...args: Parameters<typeof parse>) => {
      parsed = true;
      return parse(...args);
    }) as typeof JSON.parse;
    try {
      expect(parseManifest(" ".repeat(MAX_MANIFEST_BYTES + 1))).toMatchObject({
        ok: false,
        error: { code: "too_large" },
      });
    } finally {
      JSON.parse = parse;
    }
    expect(parsed).toBe(false);
  });

  it("refuses unknown fields, other paths, repeated plans, no plan, and a verdict at odds with itself", () => {
    const bad: unknown[] = [
      { ...valid, extra: 1 },
      { ...valid, principals: { ...valid.principals, path: "../principals.jsonl" } },
      { ...valid, repos: { ...valid.repos, path: "repos/x.jsonl" } },
      { ...valid, eligibility: [] },
      { ...valid, eligibility: [valid.eligibility[0], valid.eligibility[0]] },
      {
        ...valid,
        eligibility: [{ ...valid.eligibility[0], eligible: true, reposWithReasons: 1 }],
      },
      {
        ...valid,
        eligibility: [
          {
            ...valid.eligibility[0],
            rowsWritten: { measured: 10, limit: 5, over: false },
          },
        ],
      },
      {
        ...valid,
        eligibility: [
          {
            ...valid.eligibility[0],
            rowsWritten: { ...valid.eligibility[0]?.rowsWritten, limit: -1 },
          },
        ],
      },
      { ...valid, principals: { ...valid.principals, sha256: "A".repeat(64) } },
    ];
    for (const value of bad)
      expect(parseManifest(text(value)), text(value).slice(0, 200)).toMatchObject({
        ok: false,
        error: { code: "invalid" },
      });
  });
});

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
let made = 0;
const NO_FILE = (path: string) => ({ path, count: 0, bytes: 0, sha256: "0".repeat(64) });

const entryAt = (
  n: number,
  m: Partial<ExportRepoEntry["measures"]>,
  assets = { count: 0, bytes: 0 },
): ExportRepoEntry => {
  const id = `rep_${"0".repeat(24)}${CROCKFORD[Math.floor(n / 32)]}${CROCKFORD[n % 32]}`;
  const packBytes = m.packBytes ?? 0;
  const headerBytes = m.headerBytes ?? 100;
  const base: ExportRepoEntry = {
    sourceRepoId: id,
    repo: {
      name: `repo-${n}`,
      visibility: "private",
      description: null,
      defaultBranch: "refs/heads/main",
      pushedAt: null,
      createdAt: 0,
    },
    sequences: {
      number: 1,
      label: 1,
      milestone: 1,
      comment: 1,
      review: 1,
      thread: 1,
      reviewComment: 1,
      release: 1,
      asset: 1,
    },
    consistency: { epochGen: 0, ownerGen: 0, sourceSeq: 0, refsVersion: 0 },
    git: {
      state: "bundle",
      bundle: {
        path: exportPaths.bundle(id),
        bytes: packBytes + headerBytes,
        sha256: "0".repeat(64),
      },
      head: "branch",
      refs: 1,
      syntheticPrefix: "refs/fyrden-export/",
      syntheticRefs: 0,
      missingObjects: NO_FILE(exportPaths.missingObjects(id)),
    },
    files: Object.fromEntries(
      (Object.keys(ENTITY_FILES) as EntityFile[]).map((k) => [
        k,
        NO_FILE(exportPaths.entities(id, k)),
      ]),
    ) as ExportRepoEntry["files"],
    assets,
    measures: {
      packBytes,
      declaredObjects: 0,
      headerEntries: 2,
      headerBytes,
      validationKeys: 0,
      estimatedRowsWritten: 0,
      ...m,
    },
    eligibility: [],
  };
  return {
    ...base,
    measures: { ...base.measures, validationKeys: m.validationKeys ?? validationKeysOf(base) },
  };
};

const entry = (m: Partial<ExportRepoEntry["measures"]>, assets?: ExportRepoEntry["assets"]) =>
  entryAt(made++, m, assets);

const check = (manifest: ExportManifest, entries: readonly ExportRepoEntry[]) => {
  const c = new ArchiveEntriesCheck(manifest);
  for (const e of entries) c.add(e);
  return c.finish().map((e) => `${e.code}:${e.path?.join(".")}`);
};

describe("ArchiveEntriesCheck", () => {
  const entries = [
    entry({ packBytes: 5000, estimatedRowsWritten: 30 }),
    entry({ estimatedRowsWritten: 30 }, { count: 2, bytes: 9 }),
  ];
  const measures = entries.map((e) => ({ repo: e.sourceRepoId, ...e.measures }));
  const recorded = recordEligibility(measures, LIMITS);
  if (!recorded.ok) throw new Error("refused");
  const { plan, repoReasons } = recorded;
  const withReasons = entries.map((e) => ({
    ...e,
    eligibility: [{ plan: "free", reasons: [...(repoReasons.get(e.sourceRepoId) ?? [])] }],
  }));
  const m: ExportManifest = {
    ...valid,
    repos: { ...valid.repos, count: 2 },
    totals: {
      packBytes: 5000,
      declaredObjects: 0,
      estimatedRowsWritten: 60,
      assets: 2,
      assetBytes: 9,
    },
    eligibility: [plan],
  };

  it("accepts entries that sum to the manifest and whose recorded verdicts re-judge the same", () => {
    expect(check(m, withReasons)).toEqual([]);
  });

  it("refuses a sum, a count, a plan record or a repository's reasons that disagree", () => {
    expect(check({ ...m, totals: { ...m.totals, packBytes: 1 } }, withReasons)).toContain(
      "inconsistent:totals.packBytes",
    );
    expect(check({ ...m, repos: { ...m.repos, count: 3 } }, withReasons)).toContain(
      "inconsistent:repos.count",
    );
    expect(
      check(
        { ...m, eligibility: [{ ...plan, reposWithReasons: 2, eligible: false }] },
        withReasons,
      ),
    ).toContain("inconsistent:eligibility.0");
    const id0 = withReasons[0]?.sourceRepoId;
    const tampered = withReasons.map((e, i) =>
      i === 0 ? { ...e, eligibility: [{ plan: "free", reasons: [] }] } : e,
    );
    expect(check(m, tampered)).toContain(`inconsistent:repos.${id0}.eligibility`);
    const missingPlan = withReasons.map((e, i) => (i === 1 ? { ...e, eligibility: [] } : e));
    expect(check(m, missingPlan)).toContain(
      `inconsistent:repos.${withReasons[1]?.sourceRepoId}.eligibility`,
    );
    const otherLimit = withReasons.map((e, i) =>
      i === 0
        ? {
            ...e,
            eligibility: [
              {
                plan: "free",
                reasons: [{ code: "pack_bytes" as const, measured: 5000, limit: 999 }],
              },
            ],
          }
        : e,
    );
    expect(check(m, otherLimit)).toContain(`inconsistent:repos.${id0}.eligibility`);
  });

  it("reports a rows-written sum past the safe range exactly, instead of throwing", () => {
    const huge = [
      entry({ estimatedRowsWritten: Number.MAX_SAFE_INTEGER, packBytes: 5000 }),
      entry({ estimatedRowsWritten: 2, packBytes: 2 }),
    ];
    const c = new ArchiveEntriesCheck({ ...m, repos: { ...m.repos, count: 2 } });
    for (const e of huge) c.add(e);
    const reported = c.finish().map((e) => [`${e.code}:${e.path?.join(".")}`, e.message]);
    const errors = reported.map(([at]) => at);
    expect(errors.filter((at) => at?.includes(".measures."))).toEqual([]);
    expect(errors).toContain("inconsistent:eligibility.0");
    expect(reported).toContainEqual([
      "inconsistent:totals.estimatedRowsWritten",
      "entries sum to 9007199254740993",
    ]);
  });

  it("reports any rows-written sum past the safe range as inconsistent, never throwing", () => {
    const large = fc.integer({ min: 2 ** 52, max: Number.MAX_SAFE_INTEGER });
    fc.assert(
      fc.property(fc.array(large, { minLength: 2, maxLength: 5 }), manifest, (rows, any) => {
        const entries = rows.map((estimatedRowsWritten, i) => entryAt(i, { estimatedRowsWritten }));
        const errors = check({ ...any, repos: { ...any.repos, count: entries.length } }, entries);
        expect(errors).toContain("inconsistent:totals.estimatedRowsWritten");
        any.eligibility.forEach((_, i) => {
          expect(errors).toContain(`inconsistent:eligibility.${i}`);
        });
      }),
      { numRuns: 100 },
    );
  });

  it("reports one row past the safe range against the totals and each plan's record, and nothing else", () => {
    const MAX = Number.MAX_SAFE_INTEGER;
    const perRepo = fc.integer({ min: 0, max: 3000 });
    const limits = (plan: string) =>
      fc
        .tuple(perRepo, perRepo, perRepo, perRepo, perRepo, fc.integer({ min: 0, max: MAX - 1 }))
        .map(
          ([p, d, e, h, v, w]): ImportLimits => ({
            plan,
            maxPackBytesPerRepo: p,
            maxDeclaredObjectsPerRepo: d,
            maxHeaderEntriesPerRepo: e,
            maxHeaderBytesPerRepo: h,
            maxValidationKeysPerRepo: v,
            maxRowsWritten: w,
          }),
        );
    const rowsSummingToMax = fc
      .tuple(
        fc.integer({ min: 1, max: MAX - 1 }),
        fc.array(fc.integer({ min: 0, max: MAX }), { maxLength: 3 }),
      )
      .map(([inner, cuts]) => {
        const at = [0, ...[inner, ...cuts].sort((a, b) => a - b), MAX];
        return at.slice(1).map((cut, i) => cut - (at[i] as number));
      });
    const archive = rowsSummingToMax.chain((rows) =>
      fc.tuple(
        fc.constant(rows),
        fc.array(fc.record({ packBytes: perRepo, declaredObjects: perRepo }), {
          minLength: rows.length,
          maxLength: rows.length,
        }),
        fc.nat(rows.length - 1),
      ),
    );
    fc.assert(
      fc.property(limits("free"), limits("paid"), archive, (free, paid, [rows, sizes, bumped]) => {
        const plans = [free, paid];
        const build = (extra: number) =>
          rows.map((estimatedRowsWritten, i) => {
            const e = entryAt(i, {
              ...sizes[i],
              estimatedRowsWritten: estimatedRowsWritten + (i === bumped ? extra : 0),
            });
            const measures = { repo: e.sourceRepoId, ...e.measures };
            return {
              ...e,
              eligibility: plans.map((l) => ({
                plan: l.plan,
                reasons: recordRepoReasons(measures, l),
              })),
            };
          });
        const entries = build(0);
        const sum = (key: "packBytes" | "declaredObjects") =>
          entries.reduce((n, e) => n + e.measures[key], 0);
        const atMax: ExportManifest = {
          ...valid,
          repos: { ...valid.repos, count: entries.length },
          totals: {
            packBytes: sum("packBytes"),
            declaredObjects: sum("declaredObjects"),
            estimatedRowsWritten: MAX,
            assets: 0,
            assetBytes: 0,
          },
          eligibility: plans.map(({ plan, ...limits }, i) => {
            const reposWithReasons = entries.filter(
              (e) => (e.eligibility[i]?.reasons.length ?? 0) > 0,
            ).length;
            return {
              plan,
              limits,
              eligible: false,
              reposWithReasons,
              rowsWritten: { measured: MAX, limit: limits.maxRowsWritten, over: true },
            };
          }),
        };
        expect(check(atMax, entries)).toEqual([]);
        const after = build(1);
        expect(parseEntityLine("repoEntry", JSON.stringify(after[bumped]))).toMatchObject({
          ok: true,
        });
        expect(check(atMax, after).sort()).toEqual([
          "inconsistent:eligibility.0",
          "inconsistent:eligibility.1",
          "inconsistent:totals.estimatedRowsWritten",
        ]);
      }),
    );
  });

  it("refuses two entries for one repository, entries out of order, and names that fold to one", () => {
    const [a, b] = withReasons as [ExportRepoEntry, ExportRepoEntry];
    expect(check(m, [a, { ...a, repo: { ...a.repo, name: "other" } }])).toContain(
      `inconsistent:repos.${a.sourceRepoId}.sourceRepoId`,
    );
    expect(check(m, [b, a])).toContain(`inconsistent:repos.${a.sourceRepoId}.sourceRepoId`);
    // SQLite's NOCASE stops comparing at a NUL: these two are one name to the directory.
    const nul = [
      { ...a, repo: { ...a.repo, name: "A\u0000x" } },
      { ...b, repo: { ...b.repo, name: "a\u0000y" } },
    ];
    expect(check(m, nul)).toContain(`inconsistent:repos.${b.sourceRepoId}.repo.name`);
    const longer = [
      { ...a, repo: { ...a.repo, name: "a\u0000x" } },
      { ...b, repo: { ...b.repo, name: "a\u0000xy" } },
    ];
    expect(check(m, longer)).not.toContain(`inconsistent:repos.${b.sourceRepoId}.repo.name`);
    const folded = [
      { ...a, repo: { ...a.repo, name: "Widgets" } },
      { ...b, repo: { ...b.repo, name: "wIDGETS" } },
    ];
    expect(check(m, folded)).toContain(`inconsistent:repos.${b.sourceRepoId}.repo.name`);
    const kept = [
      { ...a, repo: { ...a.repo, name: "\u00c9" } },
      { ...b, repo: { ...b.repo, name: "\u00e9" } },
    ];
    expect(check(m, kept)).not.toContain(`inconsistent:repos.${b.sourceRepoId}.repo.name`);
  });

  it("refuses an entry past the declared count at once, keeping it out of every sum", () => {
    const c = new ArchiveEntriesCheck(m);
    for (const e of withReasons) expect(c.add(e)).toBeUndefined();
    expect(c.add(entry({ packBytes: 7 }))).toMatchObject({
      code: "inconsistent",
      path: ["repos", 2],
    });
    const errors = c.finish().map((e) => `${e.code}:${e.path?.join(".")}`);
    expect(errors).toContain("inconsistent:repos.count");
    expect(errors).not.toContain("inconsistent:totals.packBytes");
  });

  it("refuses measures at odds with the entry they describe", () => {
    const [a] = withReasons as [ExportRepoEntry];
    const id = a.sourceRepoId;
    const one = { ...m, repos: { ...m.repos, count: 1 } };
    const tweak = (measures: Partial<ExportRepoEntry["measures"]>) => [
      { ...a, measures: { ...a.measures, ...measures } },
    ];
    expect(check(one, tweak({ headerBytes: 99 }))).toContain(
      `inconsistent:repos.${id}.measures.headerBytes`,
    );
    expect(check(one, tweak({ headerEntries: 1 }))).toContain(
      `inconsistent:repos.${id}.measures.headerEntries`,
    );
    expect(check(one, tweak({ validationKeys: 0 }))).toContain(
      `inconsistent:repos.${id}.measures.validationKeys`,
    );
    const empty = {
      ...a,
      git: { ...a.git, state: "empty" as const, bundle: null, head: "unborn" as const, refs: 0 },
      measures: { ...a.measures, headerEntries: 0, headerBytes: 0, declaredObjects: 3 },
    };
    expect(check(one, [empty])).toContain(`inconsistent:repos.${id}.measures.declaredObjects`);
  });
});

describe("encodeManifest", () => {
  it("writes no version its own reader refuses", () => {
    expect(() => encodeManifest({ ...valid, format: { ...valid.format, minor: 1 } })).toThrow(
      RangeError,
    );
  });
});
