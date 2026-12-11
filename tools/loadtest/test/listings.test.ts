import { describe, expect, it } from "vitest";
import { firstRunId, listsRun, uniqueJobCount } from "../git/lib/listings.ts";

describe("firstRunId", () => {
  it("is the first listed run's id, a number read as text", () => {
    expect(firstRunId({ workflow_runs: [{ id: "r1" }, { id: "r2" }] })).toBe("r1");
    expect(firstRunId({ workflow_runs: [{ id: 7 }] })).toBe("7");
  });

  it.each([null, {}, { workflow_runs: [] }, { workflow_runs: "r1" }, { workflow_runs: [{}] }])(
    "is undefined for %j",
    (page) => {
      expect(firstRunId(page)).toBeUndefined();
    },
  );
});

describe("listsRun", () => {
  it("is true only when the listing holds the run", () => {
    expect(listsRun({ workflow_runs: [{ id: "a" }, { id: "r1" }] }, "r1")).toBe(true);
    expect(listsRun({ workflow_runs: [{ id: "a" }] }, "r1")).toBe(false);
  });

  it.each([{}, { answer: 42 }, { workflow_runs: { id: "r1" } }, [], null])(
    "is false for an answer of another shape: %j",
    (page) => {
      expect(listsRun(page, "r1")).toBe(false);
    },
  );
});

describe("uniqueJobCount", () => {
  it("counts each job id once over every page", () => {
    expect(
      uniqueJobCount([
        { jobs: [{ id: 1 }, { id: 2 }], next_cursor: "c" },
        { jobs: [{ id: 2 }, { id: 3 }], next_cursor: null },
      ]),
    ).toBe(3);
    expect(uniqueJobCount([{ jobs: [], next_cursor: null }])).toBe(0);
  });

  it.each([[[{}]], [[{ jobs: "x" }]], [[{ jobs: [{ name: "build" }] }]], [[null]]])(
    "is undefined for a malformed traversal: %j",
    (pages) => {
      expect(uniqueJobCount(pages)).toBeUndefined();
    },
  );
});
