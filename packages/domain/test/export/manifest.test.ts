import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type ImportLimits, recordEligibility } from "../../src/export/eligibility.js";
import { MAX_MANIFEST_BYTES } from "../../src/export/format.js";
import {
  ArchiveEntriesCheck,
  type ExportManifest,
  encodeManifest,
  parseManifest,
} from "../../src/export/manifest.js";
import type { ExportRepoEntry } from "../../src/export/schema-v1.js";
import * as arb from "./arbitraries.js";

const LIMITS: ImportLimits = {
  plan: "free",
  maxPackBytesPerRepo: 1000,
  maxDeclaredObjectsPerRepo: 100,
  maxHeaderEntriesPerRepo: 10,
  maxHeaderBytesPerRepo: 500,
  maxValidationKeysPerRepo: 70,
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

  it("refuses what is not an export", () => {
    for (const value of [{}, [], null, 3, { format: { name: "other", major: 1, minor: 0 } }])
      expect(parseManifest(text(value))).toMatchObject({
        ok: false,
        error: { code: "not_an_export" },
      });
    expect(parseManifest("{")).toMatchObject({ ok: false, error: { code: "invalid" } });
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

let names = 0;
const entry = (
  m: Partial<ExportRepoEntry["measures"]>,
  assets = { count: 0, bytes: 0 },
): ExportRepoEntry => {
  const base = fc.sample(arb.repoEntry, 1)[0] as ExportRepoEntry;
  return {
    ...base,
    repo: { ...base.repo, name: `repo-${names++}` },
    assets,
    measures: {
      packBytes: 0,
      declaredObjects: 0,
      headerEntries: 0,
      headerBytes: 0,
      validationKeys: 0,
      estimatedRowsWritten: 0,
      ...m,
    },
    eligibility: [],
  };
};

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
  const { plan, repoReasons } = recordEligibility(measures, LIMITS);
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

  it("reports sums past the safe range instead of throwing", () => {
    const big = Number.MAX_SAFE_INTEGER;
    const huge = [
      entry({ estimatedRowsWritten: big, packBytes: big }),
      entry({ estimatedRowsWritten: big, packBytes: big }),
    ];
    const errors = check({ ...m, repos: { ...m.repos, count: 2 } }, huge);
    expect(errors).toContain("inconsistent:totals.packBytes");
    expect(errors).toContain("inconsistent:totals.estimatedRowsWritten");
    expect(errors).toContain("inconsistent:eligibility.0");
  });

  it("refuses two entries for one repository and names that fold to one", () => {
    const [a, b] = withReasons as [ExportRepoEntry, ExportRepoEntry];
    expect(check(m, [a, { ...a, repo: { ...a.repo, name: "other" } }])).toContain(
      `inconsistent:repos.${a.sourceRepoId}`,
    );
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
});
