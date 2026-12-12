import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { estimateRowsWritten, type RowCounts } from "../../src/export/rows.js";

const counts = (c: Partial<RowCounts> = {}): RowCounts => ({
  entityLines: 0,
  subjectLinks: 0,
  assets: 0,
  packObjects: 0,
  ...c,
});

const count = fc.integer({ min: 0, max: 2 ** 40 });

describe("estimateRowsWritten", () => {
  it("counts a row for each line, subject link, asset and pack object", () => {
    expect(estimateRowsWritten(counts())).toBe(0);
    expect(
      estimateRowsWritten(counts({ entityLines: 7, subjectLinks: 5, assets: 3, packObjects: 11 })),
    ).toBe(26);
  });

  it("is the sum of its counts, and grows with each", () => {
    fc.assert(
      fc.property(count, count, count, count, (entityLines, subjectLinks, assets, packObjects) => {
        const c = { entityLines, subjectLinks, assets, packObjects };
        const rows = estimateRowsWritten(c);
        expect(rows).toBe(entityLines + subjectLinks + assets + packObjects);
        expect(estimateRowsWritten({ ...c, packObjects: packObjects + 1 })).toBe(rows + 1);
      }),
    );
  });

  it("refuses a sum past the safe integer range", () => {
    const most = Number.MAX_SAFE_INTEGER;
    expect(() => estimateRowsWritten(counts({ entityLines: most, packObjects: 1 }))).toThrow(
      RangeError,
    );
  });

  it("refuses a count that is not a non-negative safe integer", () => {
    for (const bad of [-1, 1.5, Number.NaN, 2 ** 53])
      expect(() => estimateRowsWritten(counts({ assets: bad }))).toThrow(RangeError);
  });
});
