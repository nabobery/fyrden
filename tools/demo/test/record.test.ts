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
  it("keeps a tape's secrets out of the error when VHS fails after its Env lines (a wait for text the tape never prints)", async () => {
    work = await mkdtemp(join(tmpdir(), "fyrden-record-"));
    const failure = await record(work, "fails", {
      output: join(work, "fails.gif"),
      env: { AGENT_TOKEN: MARKER },
      secrets: [MARKER],
      setup: [],
      script: ["Wait+Screen@1s /never-on-screen/"],
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(Error);
    const { message } = failure as Error;
    expect(message).toContain("Env AGENT_TOKEN=[redacted]");
    expect(message).not.toContain(MARKER);
  }, 60_000);
});
