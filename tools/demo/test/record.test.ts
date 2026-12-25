import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { record } from "../src/terminals.js";

const hasVhs = spawnSync("vhs", ["--version"]).status === 0;
const MARKER = "marker_token_d41d8cd9";
let work: string | undefined;

afterEach(async () => {
  if (work) await rm(work, { recursive: true, force: true });
});

describe.runIf(hasVhs)("record, with VHS installed", () => {
  it("keeps a tape's secrets out of the error when VHS fails after its Env lines", async () => {
    work = await mkdtemp(join(tmpdir(), "fyrden-record-"));
    const failure = await record(work, "fails", {
      output: join(work, "fails.gif"),
      env: { AGENT_TOKEN: MARKER },
      secrets: [MARKER],
      setup: [],
      script: ["Type 'sleep 5'", "Enter", "Wait@1s"],
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("vhs");
    expect((failure as Error).message).not.toContain(MARKER);
  }, 60_000);
});
