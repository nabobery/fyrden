import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";

const root = resolve(import.meta.dirname, "../../..");
const { jobs } = parse(readFileSync(resolve(root, ".github/workflows/nightly.yml"), "utf8")) as {
  jobs: { interop: { steps: { run?: string }[] } };
};

it("fails the JGit step when a jar cannot be downloaded, and exports no classpath", () => {
  const script = jobs.interop.steps.find(({ run }) => run?.includes("fetch-jars.sh"))?.run;
  if (!script) throw new Error("nightly.yml: no interop step runs fetch-jars.sh");
  const dir = mkdtempSync(join(tmpdir(), "nightly-jgit-"));
  try {
    const bin = join(dir, "bin");
    const githubEnv = join(dir, "github-env");
    mkdirSync(bin);
    writeFileSync(join(bin, "curl"), "#!/bin/sh\necho 'stub curl: 429' >&2\nexit 22\n", {
      mode: 0o755,
    });
    writeFileSync(join(bin, "java"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(githubEnv, "");
    const { status, stderr } = spawnSync("bash", ["-e", "-c", script], {
      cwd: root,
      env: { PATH: `${bin}${delimiter}${process.env.PATH}`, HOME: dir, GITHUB_ENV: githubEnv },
      encoding: "utf8",
    });
    expect(stderr).toContain("stub curl: 429");
    expect(status).toBe(22);
    expect(readFileSync(githubEnv, "utf8")).toBe("");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("caps every nightly matrix of more than two jobs, so pull requests keep runners", () => {
  const all = parse(readFileSync(resolve(root, ".github/workflows/nightly.yml"), "utf8")) as {
    jobs: Record<
      string,
      { strategy?: { "max-parallel"?: number; matrix?: Record<string, unknown> } }
    >;
  };
  const legs = (matrix: Record<string, unknown>) => {
    const axes = Object.entries(matrix).filter(([key]) => key !== "include");
    if (axes.length === 0) return ((matrix.include as unknown[] | undefined) ?? []).length;
    return axes.reduce((n, [, values]) => n * (values as unknown[]).length, 1);
  };
  const wide = Object.entries(all.jobs).flatMap(([id, { strategy }]) =>
    strategy?.matrix && legs(strategy.matrix) > 2 ? [[id, strategy["max-parallel"]] as const] : [],
  );
  expect(wide.map(([id]) => id).sort()).toEqual(["api-seeded", "interop", "mutation", "shuffle"]);
  for (const [id, cap] of wide) {
    expect(cap, id).toBeGreaterThanOrEqual(1);
    expect(cap, id).toBeLessThanOrEqual(6);
  }
});
