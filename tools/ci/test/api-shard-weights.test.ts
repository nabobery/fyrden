import { describe, expect, it } from "vitest";
import { blobFileSeconds, shardWeights } from "../src/api-shard-weights.ts";

// A blob report as Vitest writes it (flatted): strings are indexes into the array.
const blob = JSON.stringify([
  ["1", "2"],
  "5.0.3",
  ["3", "4"],
  {
    name: "5",
    result: "6",
    setupDuration: 1000,
    collectDuration: 200,
    prepareDuration: 30,
    environmentLoad: 20,
  },
  { name: "7", result: "8", setupDuration: 500 },
  "test/a.test.ts",
  { state: "9", duration: 2250 },
  "test/b.test.ts",
  { state: "9" },
  "pass",
]);

describe("blobFileSeconds", () => {
  it("adds each file's setup, collection, preparation, environment and test time", () => {
    expect(blobFileSeconds(blob)).toEqual(
      new Map([
        ["test/a.test.ts", 3.5],
        ["test/b.test.ts", 0.5],
      ]),
    );
  });

  it.each(["{}", "[]", '[["1","2"],"5.0.3",{}]', '[["1","2"],"5.0.3",["3"],{"result":"1"}]'])(
    "rejects what is not a blob report: %s",
    (text) => {
      expect(() => blobFileSeconds(text)).toThrow(/blob report/);
    },
  );
});

describe("shardWeights", () => {
  it("takes each file's median over the runs, in tenths of a second, at least one", () => {
    const runs = [
      new Map([
        ["test/b.test.ts", 10],
        ["test/a.test.ts", 0.01],
      ]),
      new Map([["test/b.test.ts", 30]]),
      new Map([["test/b.test.ts", 12.34]]),
    ];
    const weights = shardWeights(runs);
    expect(weights).toEqual({ "test/a.test.ts": 0.1, "test/b.test.ts": 12.3 });
    expect(Object.keys(weights)).toEqual(["test/a.test.ts", "test/b.test.ts"]);
    expect(shardWeights([new Map([["x", 1]]), new Map([["x", 2]])])).toEqual({ x: 1.5 });
  });
});
