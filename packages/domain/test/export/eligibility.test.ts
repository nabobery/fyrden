import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type ImportLimits,
  type ImportReason,
  type ImportReasonCode,
  judgeImportEligibility,
  MAX_PLAN_NAME_LENGTH,
  type RepoImportMeasures,
  recordEligibility,
  recordRepoReasons,
} from "../../src/export/eligibility.js";

const LIMITS: ImportLimits = {
  plan: "free",
  maxPackBytesPerRepo: 1000,
  maxDeclaredObjectsPerRepo: 100,
  maxHeaderEntriesPerRepo: 10,
  maxHeaderBytesPerRepo: 500,
  maxValidationKeysPerRepo: 70,
  maxRowsWritten: 50,
};

const repo = (id: string, m: Partial<RepoImportMeasures> = {}): RepoImportMeasures => ({
  repo: id,
  packBytes: 0,
  declaredObjects: 0,
  headerEntries: 0,
  headerBytes: 0,
  validationKeys: 0,
  estimatedRowsWritten: 0,
  ...m,
});

describe("judgeImportEligibility", () => {
  it("is eligible with every measure at its limit", () => {
    expect(
      judgeImportEligibility(
        [
          repo("rep_a", {
            packBytes: 1000,
            declaredObjects: 100,
            headerEntries: 10,
            headerBytes: 500,
            validationKeys: 70,
            estimatedRowsWritten: 50,
          }),
        ],
        LIMITS,
      ),
    ).toEqual({ eligible: true });
    expect(judgeImportEligibility([], LIMITS)).toEqual({ eligible: true });
  });

  it("names each breached limit, per repository then for the archive, in a fixed order", () => {
    expect(
      judgeImportEligibility(
        [
          repo("rep_a", { headerBytes: 501, packBytes: 1001, estimatedRowsWritten: 30 }),
          repo("rep_b", {
            headerEntries: 11,
            declaredObjects: 101,
            validationKeys: 71,
            estimatedRowsWritten: 21,
          }),
        ],
        LIMITS,
      ),
    ).toEqual({
      eligible: false,
      reasons: [
        { code: "pack_bytes", repo: "rep_a", measured: 1001, limit: 1000 },
        { code: "header_bytes", repo: "rep_a", measured: 501, limit: 500 },
        { code: "declared_objects", repo: "rep_b", measured: 101, limit: 100 },
        { code: "header_entries", repo: "rep_b", measured: 11, limit: 10 },
        { code: "validation_keys", repo: "rep_b", measured: 71, limit: 70 },
        { code: "rows_written", repo: null, measured: 51, limit: 50 },
      ],
    });
  });

  it("is eligible exactly when every measure is within its limit", () => {
    const measure = fc.integer({ min: 0, max: 2000 });
    fc.assert(
      fc.property(
        fc.array(fc.tuple(measure, measure, measure, measure, measure, measure), { maxLength: 5 }),
        (rows) => {
          const repos = rows.map(([p, d, e, h, v, w], i) =>
            repo(`rep_${i}`, {
              packBytes: p,
              declaredObjects: d,
              headerEntries: e,
              headerBytes: h,
              validationKeys: v,
              estimatedRowsWritten: w,
            }),
          );
          const verdict = judgeImportEligibility(repos, LIMITS);
          const expected =
            repos.every(
              (m) =>
                m.packBytes <= 1000 &&
                m.declaredObjects <= 100 &&
                m.headerEntries <= 10 &&
                m.headerBytes <= 500 &&
                m.validationKeys <= 70,
            ) && repos.reduce((n, m) => n + m.estimatedRowsWritten, 0) <= 50;
          expect(verdict.eligible).toBe(expected);
          if (!verdict.eligible) expect(verdict.reasons.length).toBeGreaterThan(0);
        },
      ),
    );
  });

  it("refuses measures and limits that are not non-negative safe integers", () => {
    expect(() => judgeImportEligibility([repo("rep_a", { packBytes: -1 })], LIMITS)).toThrow(
      RangeError,
    );
    expect(() =>
      judgeImportEligibility([repo("rep_a")], { ...LIMITS, maxHeaderEntriesPerRepo: Number.NaN }),
    ).toThrow(RangeError);
  });
  it("refuses, naming the quantity, rows written that sum past the safe-integer range", () => {
    const huge = [
      repo("rep_a", { packBytes: 1001, estimatedRowsWritten: Number.MAX_SAFE_INTEGER }),
      repo("rep_b", { estimatedRowsWritten: 1 }),
    ];
    expect(judgeImportEligibility(huge, LIMITS)).toEqual({
      eligible: false,
      reasons: [
        { code: "pack_bytes", repo: "rep_a", measured: 1001, limit: 1000 },
        { code: "sum_unrepresentable", repo: null, quantity: "estimatedRowsWritten", limit: 50 },
      ],
    });
    expect(
      judgeImportEligibility(
        [repo("rep_a", { estimatedRowsWritten: Number.MAX_SAFE_INTEGER })],
        LIMITS,
      ),
    ).toEqual({
      eligible: false,
      reasons: [
        {
          code: "rows_written",
          repo: null,
          measured: Number.MAX_SAFE_INTEGER,
          limit: 50,
        },
      ],
    });
  });
});

describe("recordEligibility", () => {
  it("keeps the manifest's record fixed-size, each repository's reasons with the repository", () => {
    const repos = Array.from({ length: 2000 }, (_, i) =>
      repo(`rep_${i}`, { packBytes: i % 2 === 0 ? 5000 : 0, estimatedRowsWritten: 1 }),
    );
    const recorded = recordEligibility(repos, LIMITS);
    if (!recorded.ok) throw new Error("refused");
    const { plan, repoReasons } = recorded;
    expect(plan).toEqual({
      plan: "free",
      limits: {
        maxPackBytesPerRepo: 1000,
        maxDeclaredObjectsPerRepo: 100,
        maxHeaderEntriesPerRepo: 10,
        maxHeaderBytesPerRepo: 500,
        maxValidationKeysPerRepo: 70,
        maxRowsWritten: 50,
      },
      eligible: false,
      reposWithReasons: 1000,
      rowsWritten: { measured: 2000, limit: 50, over: true },
    });
    expect(repoReasons.get("rep_0")).toEqual([{ code: "pack_bytes", measured: 5000, limit: 1000 }]);
    expect(repoReasons.get("rep_1")).toEqual([]);
    expect(JSON.stringify(plan).length).toBeLessThan(512);
  });

  it("records only the plan's limits, whatever else the caller's object carries", () => {
    const withMetadata = { ...LIMITS, displayName: "Free" } as ImportLimits;
    const recorded = recordEligibility([repo("rep_a")], withMetadata);
    if (!recorded.ok) throw new Error("refused");
    expect(Object.keys(recorded.plan.limits).sort()).toEqual([
      "maxDeclaredObjectsPerRepo",
      "maxHeaderBytesPerRepo",
      "maxHeaderEntriesPerRepo",
      "maxPackBytesPerRepo",
      "maxRowsWritten",
      "maxValidationKeysPerRepo",
    ]);
  });

  it("refuses a plan name the manifest cannot record", () => {
    for (const plan of ["", "p".repeat(MAX_PLAN_NAME_LENGTH + 1)])
      expect(() => recordEligibility([repo("rep_a")], { ...LIMITS, plan })).toThrow(RangeError);
    const longest = recordEligibility([repo("rep_a")], {
      ...LIMITS,
      plan: "p".repeat(MAX_PLAN_NAME_LENGTH),
    });
    expect(longest.ok && longest.plan.plan).toBe("p".repeat(MAX_PLAN_NAME_LENGTH));
  });

  it("is eligible exactly when the judgement is", () => {
    const recorded = recordEligibility([repo("rep_a")], LIMITS);
    expect(recorded.ok && recorded.plan.eligible).toBe(true);
    expect(recorded.ok && recorded.plan.reposWithReasons).toBe(0);
  });

  it("refuses, naming the quantity, rows written that sum past the safe-integer range", () => {
    const huge = [
      repo("rep_a", { estimatedRowsWritten: Number.MAX_SAFE_INTEGER }),
      repo("rep_b", { estimatedRowsWritten: 1 }),
    ];
    expect(recordEligibility(huge, LIMITS)).toEqual({
      ok: false,
      refusal: {
        code: "sum_unrepresentable",
        repo: null,
        quantity: "estimatedRowsWritten",
        limit: 50,
      },
    });
  });
});

describe("rows written summed past the safe-integer range", () => {
  const MAX = Number.MAX_SAFE_INTEGER;
  const rows = fc.oneof(
    fc.integer({ min: 0, max: 100 }),
    fc.integer({ min: 0, max: MAX }),
    fc.integer({ min: MAX - 1000, max: MAX }),
    fc.constant(MAX),
  );
  const measure = fc.oneof(fc.integer({ min: 0, max: 2000 }), fc.integer({ min: 0, max: MAX }));
  const repos = fc
    .array(fc.tuple(measure, measure, measure, measure, measure, rows), { maxLength: 8 })
    .map((tuples) =>
      tuples.map(([p, d, e, h, v, w], i) =>
        repo(`rep_${i}`, {
          packBytes: p,
          declaredObjects: d,
          headerEntries: e,
          headerBytes: h,
          validationKeys: v,
          estimatedRowsWritten: w,
        }),
      ),
    );
  const limits = fc
    .oneof(fc.integer({ min: 0, max: 100 }), fc.constant(MAX))
    .map((maxRowsWritten): ImportLimits => ({ ...LIMITS, maxRowsWritten }));
  const exactSum = (rs: readonly RepoImportMeasures[]) =>
    rs.reduce((n, r) => n + BigInt(r.estimatedRowsWritten), 0n);

  it("judges without throwing: refused exactly past the range, else the exact sum", () => {
    fc.assert(
      fc.property(repos, limits, (rs, l) => {
        const sum = exactSum(rs);
        const verdict = judgeImportEligibility(rs, l);
        const archive = verdict.eligible ? [] : verdict.reasons.filter((r) => r.repo === null);
        if (sum > BigInt(MAX))
          expect(archive).toEqual([
            {
              code: "sum_unrepresentable",
              repo: null,
              quantity: "estimatedRowsWritten",
              limit: l.maxRowsWritten,
            },
          ]);
        else if (sum > BigInt(l.maxRowsWritten))
          expect(archive).toEqual([
            { code: "rows_written", repo: null, measured: Number(sum), limit: l.maxRowsWritten },
          ]);
        else expect(archive).toEqual([]);
      }),
    );
  });

  it("records without throwing: refused exactly past the range, else the exact sum", () => {
    fc.assert(
      fc.property(repos, limits, (rs, l) => {
        const sum = exactSum(rs);
        const recorded = recordEligibility(rs, l);
        if (sum > BigInt(MAX)) {
          expect(recorded).toEqual({
            ok: false,
            refusal: {
              code: "sum_unrepresentable",
              repo: null,
              quantity: "estimatedRowsWritten",
              limit: l.maxRowsWritten,
            },
          });
          return;
        }
        if (!recorded.ok) throw new Error("refused a representable sum");
        expect(recorded.plan.rowsWritten).toEqual({
          measured: Number(sum),
          limit: l.maxRowsWritten,
          over: sum > BigInt(l.maxRowsWritten),
        });
      }),
    );
  });
});

describe("recordRepoReasons", () => {
  it("refuses limits that are not non-negative safe integers", () => {
    expect(() =>
      recordRepoReasons(repo("rep_a", { packBytes: 1001 }), {
        ...LIMITS,
        maxPackBytesPerRepo: Number.NaN,
      }),
    ).toThrow(RangeError);
  });
});

describe("ImportReasonCode", () => {
  it("names the code of every reason a verdict can carry", () => {
    const codes: Record<ImportReasonCode, true> = {
      pack_bytes: true,
      header_bytes: true,
      declared_objects: true,
      header_entries: true,
      validation_keys: true,
      rows_written: true,
      sum_unrepresentable: true,
    };
    const lookup = (reason: ImportReason): true => codes[reason.code];
    expect(
      lookup({
        code: "sum_unrepresentable",
        repo: null,
        quantity: "estimatedRowsWritten",
        limit: 1,
      }),
    ).toBe(true);
  });
});
