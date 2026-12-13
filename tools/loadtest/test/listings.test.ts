import { describe, expect, it } from "vitest";
import { completeJobCount, firstRunId, listsRun, runErrors } from "../git/lib/listings.ts";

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

describe("runErrors", () => {
  it("reports only messages from the requested run", () => {
    expect(runErrors({ id: "r1", errors: [] }, "r1")).toEqual([]);
    expect(runErrors({ id: "r1", errors: [{ message: "invalid" }] }, "r1")).toEqual(["invalid"]);
  });

  it.each([
    null,
    {},
    { id: "r2", errors: [] },
    { id: "r1", errors: "" },
    { id: "r1", errors: [null] },
    { id: "r1", errors: [{ message: 1 }] },
  ])("rejects a malformed or unrelated answer %j", (answer) => {
    expect(runErrors(answer, "r1")).toBeUndefined();
  });
});

describe("completeJobCount", () => {
  it("rejects more jobs than the matrix permits even while expansion is in progress", () => {
    const page = { jobs: [{ id: 1 }, { id: 2 }], next_cursor: null };
    expect(completeJobCount([page], 1)).toBeUndefined();
    expect(completeJobCount([page], 3)).toBe(2);
  });
  it("counts the jobs of a traversal that ends on a null cursor", () => {
    expect(
      completeJobCount(
        [
          { jobs: [{ id: 1 }, { id: 2 }], next_cursor: "c" },
          { jobs: [{ id: 3 }], next_cursor: null },
        ],
        3,
      ),
    ).toBe(3);
    expect(completeJobCount([{ jobs: [], next_cursor: null }], 3)).toBe(0);
  });

  it("fails a job listed again on a later page", () => {
    expect(
      completeJobCount(
        [
          { jobs: [{ id: 1 }, { id: 2 }], next_cursor: "c" },
          { jobs: [{ id: 2 }, { id: 3 }], next_cursor: null },
        ],
        4,
      ),
    ).toBeUndefined();
  });

  it.each([
    ["a page with no next_cursor", [{ jobs: [{ id: 1 }] }]],
    [
      "a non-string cursor",
      [
        { jobs: [{ id: 1 }], next_cursor: 2 },
        { jobs: [], next_cursor: null },
      ],
    ],
    ["a last page with a cursor", [{ jobs: [{ id: 1 }], next_cursor: "c" }]],
    ["an empty cursor", [{ jobs: [{ id: 1 }], next_cursor: "" }]],
    ["no pages", []],
    ["a page without jobs", [{ next_cursor: null }]],
    ["jobs that are not a list", [{ jobs: "x", next_cursor: null }]],
    ["a job without an id", [{ jobs: [{ name: "build" }], next_cursor: null }]],
    ["a page that is null", [null]],
  ])("fails %s", (_, pages) => {
    expect(completeJobCount(pages, 3)).toBeUndefined();
  });
});
