// The record the API's shards are balanced by (apps/api/test/shard-weights.json),
// from the blob reports of CI's API coverage shards:
//   gh run download <run> -p 'api-blob-*' -D <dir>   (one or more runs)
//   node tools/ci/src/api-shard-weights.ts <dir>... > apps/api/test/shard-weights.json
// Each file weighs its median, over the runs, of setup, collection and test time.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * A Vitest blob report is flatted JSON: one array, whose strings are indexes
 * into it and whose first entry is `[version, files, ...]`.
 */
export function blobFileSeconds(text: string): Map<string, number> {
  const table: unknown = JSON.parse(text);
  if (!Array.isArray(table)) throw new Error("blob report: expected an array");
  const at = (value: unknown): unknown =>
    typeof value === "string" ? table[Number(value)] : value;
  const head = at(table[0]);
  if (!Array.isArray(head)) throw new Error("blob report: no header");
  const files = at(head[1]);
  if (!Array.isArray(files)) throw new Error("blob report: no files");
  const seconds = new Map<string, number>();
  for (const ref of files) {
    const file = at(ref);
    if (typeof file !== "object" || file === null) throw new Error("blob report: bad file");
    const fields = file as Record<string, unknown>;
    const name = at(fields.name);
    const result = at(fields.result);
    if (typeof name !== "string") throw new Error("blob report: file without a name");
    const duration =
      typeof result === "object" && result !== null
        ? at((result as Record<string, unknown>).duration)
        : undefined;
    let ms = typeof duration === "number" ? duration : 0;
    for (const key of ["setupDuration", "collectDuration", "prepareDuration", "environmentLoad"]) {
      const value = fields[key];
      if (typeof value === "number") ms += value;
    }
    seconds.set(name, ms / 1000);
  }
  return seconds;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? (sorted[middle] ?? 0)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/** Each file's median over the reports, in tenths of a second (at least one), by path. */
export function shardWeights(reports: readonly Map<string, number>[]): Record<string, number> {
  const samples = new Map<string, number[]>();
  for (const report of reports) {
    for (const [name, seconds] of report) {
      const list = samples.get(name) ?? [];
      list.push(seconds);
      samples.set(name, list);
    }
  }
  return Object.fromEntries(
    [...samples]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, list]) => [name, Math.max(0.1, Math.round(median(list) * 10) / 10)]),
  );
}

function blobFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return blobFiles(path);
    return /^blob-.*\.json$/.test(entry) ? [path] : [];
  });
}

if (import.meta.main) {
  const dirs = process.argv.slice(2);
  if (dirs.length === 0) {
    console.error("usage: api-shard-weights.ts <blob report dir>...");
    process.exit(2);
  }
  const reports = dirs
    .flatMap(blobFiles)
    .map((path) => blobFileSeconds(readFileSync(path, "utf8")));
  if (reports.length === 0) throw new Error("no blob reports found");
  process.stdout.write(`${JSON.stringify(shardWeights(reports), null, 2)}\n`);
}
