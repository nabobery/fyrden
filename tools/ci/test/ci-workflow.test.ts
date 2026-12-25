import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { parseJsonc } from "../../../packages/cli/src/jsonc.ts";
import { outputLines, selectCi } from "../src/select-ci.ts";

interface Step {
  readonly name?: string;
  readonly id?: string;
  readonly if?: string;
  readonly uses?: string;
  readonly with?: Record<string, unknown>;
  readonly run?: string;
  readonly env?: Record<string, string>;
  readonly "working-directory"?: string;
}
interface Job {
  readonly name?: string;
  readonly needs?: string | string[];
  readonly if?: string;
  readonly outputs?: Record<string, string>;
  readonly strategy?: { matrix?: Record<string, unknown> };
  readonly steps?: Step[];
}

const root = resolve(import.meta.dirname, "../../..");
const source = readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8");
const workflow = parse(source) as { jobs: Record<string, Job> };
const jobs = workflow.jobs;

function job(id: string): Job {
  const found = jobs[id];
  if (!found) throw new Error(`no job ${id} in ci.yml`);
  return found;
}
const needsOf = (id: string) => [job(id).needs ?? []].flat();

const REQUIRED = {
  check: "Lint, typecheck, test, dry-run",
  dco: "DCO sign-off",
  shuffle: "Shuffle guard (order-dependent workerd tests)",
  contract: "API contracts (MCP conformance, Schemathesis)",
};

const GATES: Record<string, string> = {
  packages: "has-packages",
  api: "api",
  e2e: "e2e",
  interop: "interop",
  "contract-run": "contract",
  runner: "runner",
};

describe("ci.yml", () => {
  it("keeps the required checks' names", () => {
    for (const [id, name] of Object.entries(REQUIRED)) expect(job(id).name, id).toBe(name);
    const names = Object.values(jobs).map(({ name }) => name);
    for (const name of Object.values(REQUIRED))
      expect(
        names.filter((n) => n === name),
        name,
      ).toHaveLength(1);
  });

  it("declares every detect output a job reads, from a real step", () => {
    const outputs = job("detect").outputs ?? {};
    const read = new Set(
      [...source.matchAll(/needs\.detect\.outputs\.([\w-]+)/g)].map((m) => m[1]),
    );
    expect(read.size).toBeGreaterThan(0);
    for (const name of read) expect(Object.keys(outputs), name).toContain(name);
    const steps = new Set((job("detect").steps ?? []).flatMap(({ id }) => (id ? [id] : [])));
    for (const [name, value] of Object.entries(outputs)) {
      const step = /^\$\{\{ steps\.([\w-]+)\.outputs\.[\w-]+ \}\}$/.exec(value)?.[1];
      expect(step && steps.has(step), `${name}: ${value}`).toBe(true);
    }
  });

  it("forwards every line select-ci.ts writes, under its own name", () => {
    const outputs = job("detect").outputs ?? {};
    const lines = outputLines(selectCi({ event: "push", paths: [], workspace: [] }));
    for (const line of lines) {
      const name = line.split("=")[0] ?? "";
      expect(outputs[name], name).toBe(`\${{ steps.ci.outputs.${name} }}`);
    }
    const step = (job("detect").steps ?? []).find(({ id }) => id === "ci");
    expect(step?.run?.split(/\s+/).slice(-3)).toEqual([
      "tools/ci/src/select-ci.ts",
      "HEAD^1",
      "HEAD",
    ]);
    expect(step).not.toHaveProperty("continue-on-error");
  });

  it.each(Object.entries(GATES))("runs %s only when detect selects it", (id, output) => {
    expect(needsOf(id)).toContain("detect");
    expect(job(id).if).toBe(`needs.detect.outputs.${output} == 'true'`);
  });

  it("runs the shuffle seeds when either suite is selected, the API's step only for the API", () => {
    const run = job("shuffle-run");
    expect(needsOf("shuffle-run")).toContain("detect");
    expect(run.if).toBe(
      "needs.detect.outputs.shuffle-api == 'true' || needs.detect.outputs.shuffle-adapters == 'true'",
    );
    expect(run.strategy?.matrix?.shard).toBe(
      `\${{ fromJSON(needs.detect.outputs.shuffle-shards) }}`,
    );
    expect(run.strategy?.matrix?.pass).toBe(
      `\${{ fromJSON(needs.detect.outputs.shuffle-passes) }}`,
    );
    const gateOf = (pkg: string) =>
      (run.steps ?? []).find(({ run: command }) => command?.startsWith(`pnpm --filter ${pkg} `))
        ?.if;
    expect(gateOf("@fyrden/api")).toBe("needs.detect.outputs.shuffle-api == 'true'");
    expect(gateOf("@fyrden/adapters-cloudflare")).toBe(
      "matrix.shard == 1 && needs.detect.outputs.shuffle-adapters == 'true'",
    );
  });

  it("makes the required checks wait for detect and every job they stand for", () => {
    expect(needsOf("check").sort()).toEqual(
      ["static", "migrations", "packages", "api", "e2e", "detect", "runner"].sort(),
    );
    expect(needsOf("shuffle").sort()).toEqual(["detect", "shuffle-run"]);
    expect(needsOf("contract").sort()).toEqual(["contract-run", "detect"]);
    for (const id of ["check", "shuffle", "contract"]) expect(job(id).if, id).toBe("always()");
    expect(needsOf("deploy")).toEqual(
      expect.arrayContaining(["check", "shuffle", "interop", "contract"]),
    );
  });

  it("tells check's gate which event ran, as migrations runs only on pull requests", () => {
    expect(job("migrations").if).toBe("github.event_name == 'pull_request'");
    const gate = job("check").steps?.find(({ env }) => env?.NEEDS);
    expect(gate?.env?.EVENT).toBe(`\${{ github.event_name }}`);
    expect(job("migrations")).not.toHaveProperty("continue-on-error");
    const checks = (job("migrations").steps ?? []).filter(({ run }) => run);
    expect(checks.map(({ run }) => run)).toEqual([
      'node tools/ci/src/check-migrations.ts "$BASE" "$HEAD"',
      'node tools/ci/src/check-release-bump.ts "$HEAD"',
    ]);
    for (const check of checks) {
      expect(check).not.toHaveProperty("continue-on-error");
      expect(check).not.toHaveProperty("if");
    }
    const checkout = job("migrations").steps?.find(({ uses }) =>
      uses?.startsWith("actions/checkout@"),
    );
    expect(checkout?.with?.["fetch-depth"]).toBe(0);
    expect(checks[1]?.env?.HEAD).toBe(`\${{ github.event.pull_request.head.sha }}`);
  });

  it("deploys from main although migrations, which check needs, is skipped there", () => {
    const terms = (job("deploy").if ?? "").split(/\s*&&\s*/);
    expect(terms.sort()).toEqual(
      [
        "!cancelled()",
        "github.ref == 'refs/heads/main'",
        "github.event_name != 'pull_request'",
        ...needsOf("deploy").map((id) => `needs.${id}.result == 'success'`),
      ].sort(),
    );
  });

  it("uploads shard completion markers in e2e and shuffle-run and downloads them in their gates", () => {
    const e2eUpload = job("e2e").steps?.find(({ uses }) =>
      uses?.startsWith("actions/upload-artifact@"),
    );
    expect(e2eUpload?.if).toBeUndefined();
    expect(e2eUpload?.with).toMatchObject({
      name: `e2e-shard-\${{ matrix.shard }}`,
      path: `.ci-shards/e2e/shard-\${{ matrix.shard }}.ok`,
      "if-no-files-found": "error",
    });

    const checkDownload = job("check").steps?.find(({ uses }) =>
      uses?.startsWith("actions/download-artifact@"),
    );
    expect(checkDownload?.if).toBe(
      "needs.detect.outputs.e2e == 'true' && needs.e2e.result == 'success'",
    );
    expect(checkDownload?.with).toMatchObject({
      pattern: "e2e-shard-*",
      path: ".ci-shards/e2e",
      "merge-multiple": true,
    });

    const shuffleUpload = job("shuffle-run").steps?.find(({ uses }) =>
      uses?.startsWith("actions/upload-artifact@"),
    );
    expect(shuffleUpload?.if).toBeUndefined();
    expect(shuffleUpload?.with).toMatchObject({
      name: `shuffle-shard-\${{ matrix.pass }}-\${{ matrix.shard }}`,
      path: `.ci-shards/shuffle/pass-\${{ matrix.pass }}-shard-\${{ matrix.shard }}.ok`,
      "if-no-files-found": "error",
    });

    const shuffleDownload = job("shuffle").steps?.find(({ uses }) =>
      uses?.startsWith("actions/download-artifact@"),
    );
    expect(shuffleDownload?.if).toBe(
      "(needs.detect.outputs.shuffle-api == 'true' || needs.detect.outputs.shuffle-adapters == 'true') && needs.shuffle-run.result == 'success'",
    );
    expect(shuffleDownload?.with).toMatchObject({
      pattern: "shuffle-shard-*",
      path: ".ci-shards/shuffle",
      "merge-multiple": true,
    });
  });

  it("merges the API shards' reports in check, only when detect selected the API", () => {
    expect(jobs).not.toHaveProperty("api-coverage");
    const steps = job("check").steps ?? [];
    const gate = steps.findIndex(({ env }) => env?.NEEDS);
    const merge = steps.findIndex(({ run }) =>
      run?.includes("vitest run --merge-reports --coverage"),
    );
    const present = steps.findIndex(({ run }) => run?.includes(".vitest/blob/blob-$shard-4.json"));
    const once = steps.findIndex(({ run }) => run?.includes(".vitest/inventory.txt"));
    const upload = steps.findIndex(({ with: w }) => w?.name === "coverage-api");
    const download = steps.findIndex(({ with: w }) => w?.pattern === "api-blob-*");
    const checkout = steps.findIndex(({ uses }) => uses?.startsWith("actions/checkout@"));
    const order = [checkout, download, present, merge, once, upload];
    for (const at of order) {
      expect(at).toBeGreaterThan(gate);
      expect(steps[at]?.if).toBe("needs.detect.outputs.api == 'true'");
    }
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(steps[merge]?.run).toContain("--outputFile.json=.vitest/merged.json");
    expect(steps[merge]?.run).toContain("vitest list --filesOnly --json=.vitest/inventory.json");
    expect(steps[once]?.["working-directory"]).toBe("apps/api");
    expect(steps[present]?.["working-directory"]).toBe("apps/api");
    expect(steps[merge]?.["working-directory"]).toBe("apps/api");
    expect(steps[download]?.with).toMatchObject({
      path: "apps/api/.vitest/blob",
      "merge-multiple": true,
    });
    for (const step of steps) expect(step).not.toHaveProperty("continue-on-error");
  });

  it("hands the e2e run a gallery directory and uploads it whether or not the run passed", () => {
    const steps = job("e2e").steps ?? [];
    const run = steps.find(({ run }) => run?.includes("turbo run test:e2e"));
    expect(run?.env?.FYRDEN_GALLERY_DIR).toBe("tools/ci/.gallery");
    expect(run?.run).not.toContain("--env-mode");
    const turbo = parseJsonc<{ tasks: Record<string, { passThroughEnv?: string[] }> }>(
      readFileSync(resolve(root, "turbo.json"), "utf8"),
    );
    expect(turbo.tasks["test:e2e"]?.passThroughEnv).toContain("FYRDEN_GALLERY_DIR");
    const upload = steps.find(({ with: w }) => w?.path === "tools/ci/.gallery");
    expect(upload?.uses).toMatch(/^actions\/upload-artifact@/);
    expect(upload?.if).toBe("always()");
    expect(upload?.with).toMatchObject({
      name: `web-ui-gallery-shard-\${{ matrix.shard }}`,
      "include-hidden-files": true,
      "if-no-files-found": "ignore",
    });
    expect(steps.indexOf(upload as Step)).toBeGreaterThan(steps.indexOf(run as Step));
  });
});

const hasJq = spawnSync("jq", ["--version"]).status === 0;

type Result = "success" | "failure" | "cancelled" | "skipped";

function gateScript(id: string): string {
  const script = job(id).steps?.find(({ env }) => env?.NEEDS === `\${{ toJSON(needs) }}`)?.run;
  if (!script) throw new Error(`${id}: no step reads the needs context`);
  return script;
}

const E2E_MARKERS = ["shard-1.ok", "shard-2.ok"];
const shuffleMarkers = (seeds: number, shards: number) =>
  Array.from({ length: seeds }, (_, p) =>
    Array.from({ length: shards }, (_, s) => `pass-${p + 1}-shard-${s + 1}.ok`),
  ).flat();
const SHUFFLE_API_MARKERS = shuffleMarkers(3, 4);
const SHUFFLE_ADAPTERS_MARKERS = shuffleMarkers(3, 1);

function passes(
  id: string,
  needs: Record<string, unknown>,
  markers?: readonly string[],
  event = "pull_request",
): boolean {
  const dir = mkdtempSync(join(tmpdir(), `ci-gate-${id}-`));
  try {
    for (const file of markers ?? []) writeFileSync(join(dir, file), "ok\n");
    const { status } = spawnSync("bash", ["-e", "-c", gateScript(id)], {
      env: {
        ...process.env,
        NEEDS: JSON.stringify(needs),
        EVENT: event,
        E2E_SHARDS_DIR: dir,
        SHUFFLE_SHARDS_DIR: dir,
      },
      encoding: "utf8",
    });
    return status === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const SELECTED_NONE = {
  api: "false",
  e2e: "false",
  contract: "false",
  interop: "false",
  "shuffle-api": "false",
  "shuffle-adapters": "false",
  "shuffle-shards": "[1]",
  "shuffle-passes": "[1,2,3]",
  "has-packages": "false",
  runner: "false",
};
const SELECTED_ALL = {
  ...Object.fromEntries(Object.keys(SELECTED_NONE).map((k) => [k, "true"])),
  "shuffle-shards": "[1,2,3,4]",
  "shuffle-passes": "[1,2,3,4,5,6]",
};

const detect = (result: Result, outputs: Record<string, string> = SELECTED_NONE) => ({
  result,
  outputs,
});
const done = (result: Result) => ({ result, outputs: {} });

describe.skipIf(!hasJq && !process.env.CI)("the required checks' gates", () => {
  const checkNeeds = (
    results: Partial<Record<string, Result>>,
    detected = detect("success", SELECTED_ALL),
  ) => ({
    static: done(results.static ?? "success"),
    migrations: done(results.migrations ?? "success"),
    packages: done(results.packages ?? "success"),
    api: done(results.api ?? "success"),
    e2e: done(results.e2e ?? "success"),
    runner: done(results.runner ?? "success"),
    detect: detected,
  });

  it("passes check when every part passed", () => {
    expect(passes("check", checkNeeds({}), E2E_MARKERS)).toBe(true);
  });

  it.each<[string, Result, boolean]>([
    ["pull_request", "success", true],
    ["pull_request", "skipped", false],
    ["pull_request", "failure", false],
    ["pull_request", "cancelled", false],
    ["push", "skipped", true],
    ["push", "failure", false],
    ["push", "cancelled", false],
    ["workflow_dispatch", "skipped", true],
    ["workflow_dispatch", "failure", false],
    ["merge_group", "skipped", false],
    ["", "skipped", false],
  ])("on event %j with migrations %s, check passes: %s", (event, result, expected) => {
    expect(passes("check", checkNeeds({ migrations: result }), E2E_MARKERS, event)).toBe(expected);
  });

  it("accepts no other job's skip on a push", () => {
    for (const id of ["static", "packages", "api", "e2e", "runner"])
      expect(
        passes(
          "check",
          checkNeeds({ migrations: "skipped", [id]: "skipped" }),
          E2E_MARKERS,
          "push",
        ),
        id,
      ).toBe(false);
  });

  it("fails check when e2e reports success but a shard marker is missing", () => {
    expect(passes("check", checkNeeds({}), ["shard-1.ok"])).toBe(false);
    expect(passes("check", checkNeeds({}), ["shard-2.ok"])).toBe(false);
    expect(passes("check", checkNeeds({}), [])).toBe(false);
  });

  it("passes check with every gated job skipped as detect left them out", () => {
    const skipped: Partial<Record<string, Result>> = {
      packages: "skipped",
      api: "skipped",
      e2e: "skipped",
      runner: "skipped",
    };
    expect(passes("check", checkNeeds(skipped, detect("success")))).toBe(true);
  });

  it.each(["packages", "api", "e2e", "runner"])(
    "fails check when %s was skipped though detect selected it",
    (id) => {
      const output = id === "packages" ? "has-packages" : id;
      const outputs = { ...SELECTED_NONE, [output]: "true" };
      expect(
        passes("check", checkNeeds({ [id]: "skipped" }, detect("success", outputs)), E2E_MARKERS),
      ).toBe(false);
    },
  );

  it.each(["failure", "cancelled"] as const)("fails check when detect's result is %s", (result) => {
    const skipped: Partial<Record<string, Result>> = {
      packages: "skipped",
      api: "skipped",
      e2e: "skipped",
      runner: "skipped",
    };
    expect(passes("check", checkNeeds(skipped, detect(result)))).toBe(false);
  });

  it.each(["static", "detect"])("fails check when %s was skipped", (id) => {
    const needs = checkNeeds({});
    expect(
      passes(
        "check",
        { ...needs, [id]: { ...needs[id as "static"], result: "skipped" } },
        E2E_MARKERS,
      ),
    ).toBe(false);
  });

  it.each(["static", "detect", "migrations"])("fails check when %s is missing", (id) => {
    const needs = Object.fromEntries(
      Object.entries(checkNeeds({})).filter(([name]) => name !== id),
    );
    expect(passes("check", needs, E2E_MARKERS)).toBe(false);
  });

  it.each([{}, { api: "" }, { api: "False" }, { api: "true" }])(
    "rejects an API skip without an explicit false output: %j",
    (outputs) => {
      expect(
        passes("check", checkNeeds({ api: "skipped" }, detect("success", outputs)), E2E_MARKERS),
      ).toBe(false);
    },
  );

  it.each(["failure", "cancelled"] as const)(
    "fails check when a selected job's result is %s",
    (result) => {
      expect(passes("check", checkNeeds({ api: result }), E2E_MARKERS)).toBe(false);
      expect(passes("check", checkNeeds({ static: result }), E2E_MARKERS)).toBe(false);
    },
  );

  it("gates the shuffle check on detect, both shuffle outputs, and every expected shard marker", () => {
    const none = detect("success");
    expect(
      passes("shuffle", {
        detect: none,
        "shuffle-run": done("skipped"),
      }),
    ).toBe(true);
    expect(
      passes("shuffle", {
        detect: none,
        "shuffle-run": done("success"),
      }),
    ).toBe(true);

    const apiSelected = detect("success", {
      ...SELECTED_NONE,
      "shuffle-api": "true",
      "shuffle-shards": "[1,2,3,4]",
    });
    expect(
      passes(
        "shuffle",
        { detect: apiSelected, "shuffle-run": done("skipped") },
        SHUFFLE_API_MARKERS,
      ),
    ).toBe(false);
    expect(
      passes(
        "shuffle",
        { detect: apiSelected, "shuffle-run": done("success") },
        SHUFFLE_API_MARKERS,
      ),
    ).toBe(true);
    expect(
      passes(
        "shuffle",
        { detect: apiSelected, "shuffle-run": done("success") },
        SHUFFLE_API_MARKERS.filter((m) => m !== "pass-3-shard-4.ok"),
      ),
    ).toBe(false);

    const adaptersSelected = detect("success", {
      ...SELECTED_NONE,
      "shuffle-adapters": "true",
      "shuffle-shards": "[1]",
    });
    expect(
      passes(
        "shuffle",
        {
          detect: adaptersSelected,
          "shuffle-run": done("skipped"),
        },
        SHUFFLE_ADAPTERS_MARKERS,
      ),
    ).toBe(false);
    expect(
      passes(
        "shuffle",
        {
          detect: adaptersSelected,
          "shuffle-run": done("success"),
        },
        SHUFFLE_ADAPTERS_MARKERS,
      ),
    ).toBe(true);
    expect(
      passes(
        "shuffle",
        {
          detect: adaptersSelected,
          "shuffle-run": done("success"),
        },
        SHUFFLE_ADAPTERS_MARKERS.filter((m) => m !== "pass-2-shard-1.ok"),
      ),
    ).toBe(false);

    const badVector = detect("success", {
      ...SELECTED_NONE,
      "shuffle-api": "true",
      "shuffle-shards": "[1]",
    });
    expect(
      passes("shuffle", { detect: badVector, "shuffle-run": done("success") }, SHUFFLE_API_MARKERS),
    ).toBe(false);

    expect(
      passes("shuffle", {
        detect: detect("failure"),
        "shuffle-run": done("skipped"),
      }),
    ).toBe(false);
    expect(
      passes("shuffle", {
        detect: none,
        "shuffle-run": done("failure"),
      }),
    ).toBe(false);
    expect(
      passes("shuffle", {
        detect: none,
        "shuffle-run": done("cancelled"),
      }),
    ).toBe(false);
  });

  it("gates the shuffle check on six seeds' markers when detect selects them", () => {
    const sixSeeds = detect("success", {
      ...SELECTED_NONE,
      "shuffle-api": "true",
      "shuffle-shards": "[1,2,3,4]",
      "shuffle-passes": "[1,2,3,4,5,6]",
    });
    const markers = shuffleMarkers(6, 4);
    const gate = (outputs: ReturnType<typeof detect>, files: readonly string[]) =>
      passes("shuffle", { detect: outputs, "shuffle-run": done("success") }, files);
    expect(gate(sixSeeds, markers)).toBe(true);
    expect(gate(sixSeeds, SHUFFLE_API_MARKERS)).toBe(false);
    expect(
      gate(
        sixSeeds,
        markers.filter((m) => m !== "pass-5-shard-2.ok"),
      ),
    ).toBe(false);

    const adaptersSixSeeds = detect("success", {
      ...SELECTED_NONE,
      "shuffle-adapters": "true",
      "shuffle-shards": "[1]",
      "shuffle-passes": "[1,2,3,4,5,6]",
    });
    expect(gate(adaptersSixSeeds, shuffleMarkers(6, 1))).toBe(false);

    for (const vector of ["", "[1,2]", "[1,2,3,4]", "[2,3,4]", "[1,2,3,4,5,6,7]"]) {
      const odd = detect("success", {
        ...SELECTED_NONE,
        "shuffle-api": "true",
        "shuffle-shards": "[1,2,3,4]",
        "shuffle-passes": vector,
      });
      expect(gate(odd, shuffleMarkers(7, 4))).toBe(false);
    }
  });

  it("gates the contract check on detect and its contract output", () => {
    const none = detect("success");
    const selected = detect("success", SELECTED_ALL);
    expect(passes("contract", { detect: none, "contract-run": done("skipped") })).toBe(true);
    expect(passes("contract", { detect: selected, "contract-run": done("success") })).toBe(true);
    expect(passes("contract", { detect: selected, "contract-run": done("skipped") })).toBe(false);
    expect(passes("contract", { detect: selected, "contract-run": done("failure") })).toBe(false);
    expect(passes("contract", { detect: detect("failure"), "contract-run": done("skipped") })).toBe(
      false,
    );
    expect(
      passes("contract", { detect: detect("cancelled"), "contract-run": done("success") }),
    ).toBe(false);
  });
});

describe.skipIf(!hasJq && !process.env.CI)("the package filters", () => {
  function filters(packages: string): { status: number | null; stdout: string } {
    const step = job("packages").steps?.find(({ env }) => env?.PACKAGES !== undefined);
    const script = step?.run
      ?.split("\n")
      .filter((line) => !/^\s*pnpm /.test(line))
      .join("\n");
    if (!script) throw new Error("packages: no step reads the package list");
    const { status, stdout } = spawnSync("bash", ["-e", "-c", script], {
      env: { ...process.env, PACKAGES: packages },
      encoding: "utf8",
    });
    return { status, stdout };
  }

  it("gives one --filter a selected package", () => {
    const { status, stdout } = filters('["@fyrden/domain","@fyrden/web"]');
    expect(status).toBe(0);
    expect(stdout).toContain("packages: --filter=@fyrden/domain --filter=@fyrden/web");
  });

  it.each([
    "[]",
    '["@fyrden/api"]',
    '["$(touch /tmp/x)"]',
    '["@fyrden/web; rm -rf /"]',
    '"@fyrden/web"',
    "",
  ])("refuses %j", (packages) => {
    expect(filters(packages).status).not.toBe(0);
  });
});

describe("check's API shard report check", () => {
  const script = () => {
    const run = job("check").steps?.find(({ run }) =>
      run?.includes(".vitest/blob/blob-$shard-4.json"),
    )?.run;
    if (!run) throw new Error("no shard report check in check");
    return run;
  };
  const present = (shards: readonly number[]) => {
    const dir = mkdtempSync(join(tmpdir(), "ci-api-blobs-"));
    try {
      mkdirSync(join(dir, ".vitest/blob"), { recursive: true });
      for (const shard of shards)
        writeFileSync(join(dir, `.vitest/blob/blob-${shard}-4.json`), "{}");
      return spawnSync("bash", ["-e", "-c", script()], { cwd: dir, encoding: "utf8" }).status === 0;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("passes with all four shards' reports", () => {
    expect(present([1, 2, 3, 4])).toBe(true);
  });

  it.each([1, 2, 3, 4])("fails when shard %i's report is missing", (missing) => {
    expect(present([1, 2, 3, 4].filter((shard) => shard !== missing))).toBe(false);
  });
});

describe("check's one-run-per-file check of the API shards", () => {
  const script = () => {
    const run = job("check").steps?.find(({ run }) => run?.includes(".vitest/inventory.txt"))?.run;
    if (!run) throw new Error("no one-run-per-file check in check");
    return run;
  };
  const once = (inventory: readonly string[], ran: readonly string[]) => {
    const dir = mkdtempSync(join(tmpdir(), "ci-api-inventory-"));
    try {
      mkdirSync(join(dir, ".vitest"));
      const list = inventory.map((file) => ({ file, projectName: "api" }));
      writeFileSync(join(dir, ".vitest/inventory.json"), JSON.stringify(list));
      const testResults = ran.map((name) => ({ name, status: "passed" }));
      writeFileSync(join(dir, ".vitest/merged.json"), JSON.stringify({ testResults }));
      return spawnSync("bash", ["-e", "-c", script()], { cwd: dir, encoding: "utf8" }).status === 0;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const files = ["/w/test/a.test.ts", "/w/test/b.test.ts", "/w/test/c.test.ts"];

  it("passes when the merged report has each listed file once, in any order", () => {
    expect(once(files, [...files].reverse())).toBe(true);
  });

  it("fails when a file did not run, ran twice, is not in the suite, or is in two projects", () => {
    expect(once(files, files.slice(1))).toBe(false);
    expect(once(files, [...files, files[0] ?? ""])).toBe(false);
    expect(once(files, [...files, "/w/test/z.test.ts"])).toBe(false);
    expect(once([], [])).toBe(false);
    const twice = [files[0] ?? "", ...files];
    expect(once(twice, twice)).toBe(false);
  });
});

describe("the runner job's releases", () => {
  const runOf = (version: string) =>
    job("runner").steps?.find(
      ({ env, run }) => env?.RUNNER_VERSION === version && run?.includes("test:runner"),
    )?.run;

  it("runs every runner file on 6.0.0 and all but the release-independent one on 5.4.1", () => {
    expect(runOf("6.0.0")).toBe("pnpm --filter @fyrden/ci-tools test:runner");
    expect(runOf("5.4.1")).toBe(
      "pnpm --filter @fyrden/ci-tools test:runner --exclude runner/raw-live-logs.test.ts",
    );
  });

  it("keeps raw-live-logs.test.ts independent of the release it is left out for", () => {
    const test = readFileSync(resolve(root, "tools/ci/runner/raw-live-logs.test.ts"), "utf8");
    expect(test).not.toMatch(/RUNNER_VERSION|runnerVersion|\.\/binary(\.ts|\.js)?["']/);
  });
});
