import { describe, expect, it } from "vitest";
import { parseWorkflow } from "../../src/ci/parse.js";
import { jobPayload, jobPayloadBytes } from "../../src/ci/payload.js";
import {
  actionGrant,
  forgeUsesRewrite,
  LEGACY_TASK_ACTIONS,
  parseTaskActions,
  storedAction,
  type TaskActions,
  unavailableAction,
  withoutLocal,
} from "../../src/ci/task-actions.js";

const tools = {
  repoId: "repo_tools",
  ownerId: "usr_acct",
  lastTransfer: null,
  owner: "Acct",
  name: "Tools",
};

const actions: TaskActions = {
  origin: "https://forge.example",
  steps: { "acct/tools": tools, "actions/checkout": "github" },
};

function workflow(steps: string) {
  const parsed = parseWorkflow(
    "w.yml",
    new TextEncoder().encode(`on: push\njobs:\n  build:\n    runs-on: x\n    steps:\n${steps}`),
  );
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  return parsed.workflow;
}

describe("forgeUsesRewrite", () => {
  const rewrite = forgeUsesRewrite(actions);

  it("writes a forge pair as a URL on the runner's origin, with the repository's own name", () => {
    expect(rewrite("acct/TOOLS@v1")).toBe("https://forge.example/Acct/Tools@v1");
    expect(rewrite("ACCT/tools/sub/dir@abc")).toBe("https://forge.example/Acct/Tools/sub/dir@abc");
  });

  it("leaves github.com pairs, unknown pairs, local and docker actions as written", () => {
    for (const uses of ["actions/checkout@v4", "other/thing@v1", "./local", "docker://alpine:3"])
      expect(rewrite(uses)).toBe(uses);
  });

  it("leaves a pair made unavailable as written", () => {
    expect(forgeUsesRewrite(withoutLocal(actions, "payload"))("acct/tools@v1")).toBe(
      "acct/tools@v1",
    );
  });
});

describe("payload size with the rewrite", () => {
  it("counts exactly what is built", () => {
    const model = workflow("      - uses: acct/tools/sub@v1\n      - uses: actions/checkout@v4\n");
    const instance = { name: "build", runsOn: ["x"] };
    const rewrite = forgeUsesRewrite(actions);
    const built = jobPayload(model, "build", instance, rewrite);
    expect(jobPayloadBytes(model, "build", instance, rewrite)).toBe(built.byteLength);
    expect(new TextDecoder().decode(built)).toContain('"https://forge.example/Acct/Tools/sub@v1"');
    expect(jobPayloadBytes(model, "build", instance)).toBeLessThan(built.byteLength);
  });
});

describe("actionGrant", () => {
  it("maps each forge path, case-folded, to its repository and ownership as resolved", () => {
    expect(actionGrant(actions)).toEqual({
      "acct/tools": { repoId: "repo_tools", ownerId: "usr_acct", lastTransfer: null },
    });
  });

  it("grants nothing for github.com, unavailable or legacy resolutions", () => {
    expect(actionGrant(withoutLocal(actions, "paused"))).toEqual({});
    expect(actionGrant(LEGACY_TASK_ACTIONS)).toEqual({});
  });
});

describe("stored resolutions", () => {
  it("reads a task assigned before resolution as every pair on github.com", () => {
    expect(parseTaskActions(null)).toBe(LEGACY_TASK_ACTIONS);
    expect(unavailableAction(LEGACY_TASK_ACTIONS)).toBeUndefined();
  });

  it("round-trips what an offer stores", () => {
    const stored: TaskActions = {
      origin: "https://f",
      steps: {
        "a/b": storedAction({ kind: "local", ...tools }),
        "c/d": storedAction({ kind: "github" }),
        "e/f": storedAction({ kind: "unavailable", reason: "binding_changed" }),
      },
    };
    expect(parseTaskActions(JSON.stringify(stored))).toEqual(stored);
    expect(unavailableAction(stored)).toEqual({ pair: "e/f", reason: "binding_changed" });
  });
});
