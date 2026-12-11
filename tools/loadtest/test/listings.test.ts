import { describe, expect, it } from "vitest";
import { completeJobCount, firstRunId, listsRun } from "../git/lib/listings.ts";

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

describe("completeJobCount", () => {
  it("counts the jobs of a traversal that ends on a null cursor", () => {
    expect(
      completeJobCount([
        { jobs: [{ id: 1 }, { id: 2 }], next_cursor: "c" },
        { jobs: [{ id: 3 }], next_cursor: null },
      ]),
    ).toBe(3);
    expect(completeJobCount([{ jobs: [], next_cursor: null }])).toBe(0);
  });

  it("fails a job listed again on a later page", () => {
    expect(
      completeJobCount([
        { jobs: [{ id: 1 }, { id: 2 }], next_cursor: "c" },
        { jobs: [{ id: 2 }, { id: 3 }], next_cursor: null },
      ]),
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
    expect(completeJobCount(pages)).toBeUndefined();
  });
});
