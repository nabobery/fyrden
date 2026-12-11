import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

describe("watcher limits", () => {
  it.each([
    ["busy-feed.ts", "FYRDEN_LOADTEST_READERS"],
    ["notify-fanout.ts", "FYRDEN_LOADTEST_WATCHERS"],
  ])("%s refuses more than an event tells at once", async (script, variable) => {
    const failed = await promisify(execFile)(
      process.execPath,
      [join(import.meta.dirname, "../git", script)],
      {
        env: {
          ...process.env,
          FYRDEN_LOADTEST_ORIGIN: "http://127.0.0.1:1",
          FYRDEN_LOADTEST_TOKEN: "fyd_synthetic_limit",
          [variable]: "101",
        },
      },
    ).catch((error: { code: number; stderr: string }) => error);
    expect("code" in failed && failed.code).not.toBe(0);
    expect(failed.stderr).toContain(`${variable} must be at most 100`);
  });
});
