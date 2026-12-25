// Splits the suite for `--shard=n/m` by each file's recorded time. Only the
// split changes: the plugin keeps the sequencer Vitest chose (seeded file
// shuffling included) and replaces its `shard`. Runs in Node, in the config.
import { relative, sep } from "node:path";
import type { Plugin } from "vitest/config";
import type { TestSequencerConstructor, TestSpecification } from "vitest/node";
import weights from "../shard-weights.json" with { type: "json" };

/** Seconds a test file took under coverage on CI, by path from the API package. */
export type ShardWeights = Readonly<Record<string, number>>;

export function shardWeights(record: unknown): ShardWeights {
  if (typeof record !== "object" || record === null || Array.isArray(record))
    throw new Error("shard weights: expected an object of file paths");
  for (const [path, seconds] of Object.entries(record)) {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0)
      throw new Error(`shard weights: ${path} needs a positive number of seconds`);
  }
  return record as ShardWeights;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length === 0) return 1;
  return sorted.length % 2
    ? (sorted[middle] ?? 1)
    : ((sorted[middle - 1] ?? 1) + (sorted[middle] ?? 1)) / 2;
}

/**
 * Every item in exactly one of `count` shards, heaviest first into the
 * lightest shard so far; a file the record lacks weighs the record's median.
 * Ties fall to the path, so every job computes the same split.
 */
export function partition<T>(
  items: readonly T[],
  pathOf: (item: T) => string,
  record: ShardWeights,
  count: number,
): T[][] {
  if (!Number.isSafeInteger(count) || count < 1) throw new Error(`shard count ${count}`);
  const unknown = median(Object.values(record));
  const weighed = items
    .map((item) => {
      const path = pathOf(item);
      return {
        item,
        path,
        weight: Object.hasOwn(record, path) ? (record[path] ?? unknown) : unknown,
      };
    })
    .sort((a, b) => b.weight - a.weight || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const shards = Array.from({ length: count }, () => ({ total: 0, items: [] as T[] }));
  for (const { item, weight } of weighed) {
    let lightest = shards[0];
    for (const shard of shards) if (lightest && shard.total < lightest.total) lightest = shard;
    if (!lightest) throw new Error("no shard");
    lightest.items.push(item);
    lightest.total += weight;
  }
  return shards.map(({ items: shard }) => shard);
}

const balanced = new WeakSet<TestSequencerConstructor>();

export function balancedShards(record: ShardWeights = shardWeights(weights)): Plugin {
  return {
    name: "fyrden:balanced-shards",
    configureVitest({ vitest }) {
      // Unsharded runs keep Vitest's own sequencer, which it checks by identity
      // to print the shuffle seed.
      if (!vitest.config.shard) return;
      // Called once for each project; the sequencer is the root's.
      const Chosen = vitest.config.sequence.sequencer;
      if (balanced.has(Chosen)) return;
      const Balanced = class extends Chosen {
        override shard = async (files: TestSpecification[]): Promise<TestSpecification[]> => {
          const { shard, root } = vitest.config;
          if (!shard) return files;
          const shards = partition(
            files,
            (spec) => relative(root, spec.moduleId).split(sep).join("/"),
            record,
            shard.count,
          );
          return shards[shard.index - 1] ?? [];
        };
      };
      balanced.add(Balanced);
      vitest.config.sequence.sequencer = Balanced;
    },
  };
}
