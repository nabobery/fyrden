import { appendFileSync } from "node:fs";
import { basename } from "node:path";
import { test } from "vitest";

/** Appends the case file's name to $SHARD_ORDER_FILE when its test runs. */
export function recordRun(file: string): void {
  test("runs", () => {
    const out = process.env.SHARD_ORDER_FILE;
    if (!out) throw new Error("SHARD_ORDER_FILE is not set");
    appendFileSync(out, `${basename(file)}\n`);
  });
}
