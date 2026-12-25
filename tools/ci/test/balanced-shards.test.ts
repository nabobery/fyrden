import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { partition, shardWeights } from "../../../apps/api/test/setup/balanced-shards.ts";

const fixture = resolve(import.meta.dirname, "fixtures/balanced-shards");
const vitestBin = join(
  dirname(createRequire(import.meta.url).resolve("vitest/package.json")),
  "vitest.mjs",
);

function run(...args: string[]): { order: string[]; stdout: string } {
  const dir = mkdtempSync(join(tmpdir(), "fyrden-balanced-shards-"));
  const out = join(dir, "order");
  try {
    const { status, stderr, stdout } = spawnSync(
      process.execPath,
      [vitestBin, "run", "--root", fixture, "--reporter=dot", ...args],
      { env: { ...process.env, SHARD_ORDER_FILE: out }, encoding: "utf8" },
    );
    if (status !== 0) throw new Error(`vitest exited ${status}\n${stdout}\n${stderr}`);
    return { order: readFileSync(out, "utf8").trim().split("\n"), stdout };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ran = (...args: string[]) => run(...args).order;
const shuffled = (shard: string, seed: number) =>
  ran(`--shard=${shard}`, "--sequence.shuffle.files", `--sequence.seed=${seed}`);

// Each case starts Vitest several times.
describe("the API's balanced shards, in a real Vitest run", { timeout: 60_000 }, () => {
  it("splits by recorded weight, heaviest first, an unrecorded file at the median", () => {
    expect(ran("--shard=1/2").sort()).toEqual(["a.case.ts", "d.case.ts", "h.case.ts"]);
    expect(ran("--shard=2/2").sort()).toEqual([
      "b.case.ts",
      "c.case.ts",
      "e.case.ts",
      "f.case.ts",
      "g.case.ts",
    ]);
  });

  it("keeps Vitest's seeded file shuffle inside a shard", () => {
    const orders = [1, 2, 3, 4].map((seed) => shuffled("2/2", seed));
    const members = ran("--shard=2/2").sort();
    for (const order of orders) expect([...order].sort()).toEqual(members);
    expect(new Set(orders.map((order) => order.join())).size).toBeGreaterThan(1);
    expect(shuffled("2/2", 3)).toEqual(orders[2]);
  });

  it("leaves an unsharded run to Vitest, which prints the shuffle's seed", () => {
    const { order, stdout } = run("--sequence.shuffle.files", "--sequence.seed=7");
    expect(order).toHaveLength(8);
    expect(stdout).toContain('Running tests with seed "7"');
  });
});

describe("partition", () => {
  const record = shardWeights({ "x/a": 9, "x/b": 7, "x/c": 5, "x/d": 3, "x/e": 1 });

  it("puts every item in exactly one shard, whatever the input order", () => {
    const paths = ["x/a", "x/b", "x/c", "x/d", "x/e", "x/new", "y/new"];
    for (const count of [1, 2, 3, 4, 7, 9]) {
      const forward = partition(paths, (path) => path, record, count);
      const backward = partition([...paths].reverse(), (path) => path, record, count);
      expect(forward).toHaveLength(count);
      expect(forward.flat().sort()).toEqual([...paths].sort());
      expect(backward).toEqual(forward);
    }
  });

  it("evens the shards' recorded totals", () => {
    const shards = partition(["x/a", "x/b", "x/c", "x/d", "x/e"], (path) => path, record, 2);
    expect(shards).toEqual([
      ["x/a", "x/d", "x/e"],
      ["x/b", "x/c"],
    ]);
  });

  it.each([[[]], [null], [{ "x/a": 0 }], [{ "x/a": "9" }], [{ "x/a": Number.NaN }]])(
    "rejects a malformed record: %j",
    (bad) => {
      expect(() => shardWeights(bad)).toThrow(/shard weights/);
    },
  );

  it("reads the committed record: seconds by API test file", () => {
    const weights = shardWeights(
      JSON.parse(
        readFileSync(
          resolve(import.meta.dirname, "../../../apps/api/test/shard-weights.json"),
          "utf8",
        ),
      ),
    );
    expect(Object.keys(weights).length).toBeGreaterThan(400);
    expect(Object.keys(weights).every((path) => /^test\/.+\.test\.ts$/.test(path))).toBe(true);
  });
});
