import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type CiSelection,
  changedLines,
  outputLines,
  type PackageReads,
  type SelectionInput,
  selectCi,
  TURBO_DRY_RUN,
  workspaceReads,
} from "../src/select-ci.ts";
import { changedEntries } from "../src/select-mutation.ts";

const run = promisify(execFile);
const root = resolve(import.meta.dirname, "../../..");

const source = {
  domain: ["packages/domain/src/index.ts", "packages/domain/turbo.json"],
  testing: ["packages/testing/src/index.ts"],
  adapters: ["packages/adapters-cloudflare/src/r2.ts"],
  web: ["apps/web/app/routes/home.tsx"],
  api: [
    "apps/api/src/app.ts",
    "apps/api/src/http/body.ts",
    "apps/api/src/queues/consumer.ts",
    "apps/api/src/do/RepoDO.ts",
    "apps/api/src/do/base/outbox.ts",
    "apps/api/vitest.config.ts",
  ],
  ciTools: ["tools/ci/e2e/wrangler-dev.ts", "tools/ci/src/select-ci.ts"],
};
const workspace: PackageReads[] = [
  {
    name: "@fyrden/adapters-cloudflare",
    reads: [
      ...source.adapters,
      "packages/adapters-cloudflare/test/r2.test.ts",
      ...source.domain,
      ...source.testing,
    ],
  },
  {
    name: "@fyrden/api",
    reads: [
      ...source.api,
      "apps/api/test/app.test.ts",
      "apps/api/test/setup/global.ts",
      "apps/api/test/fixtures/ci-sealed-box/sealed-box.json",
      ...source.adapters,
      ...source.domain,
      ...source.testing,
    ],
  },
  {
    name: "@fyrden/ci-tools",
    reads: [...source.ciTools, "tools/ci/test/select-ci.test.ts", ...source.domain],
  },
  { name: "@fyrden/cli", reads: ["packages/cli/src/index.ts"] },
  {
    name: "@fyrden/demo",
    reads: ["tools/demo/src/screens.ts", "tools/demo/test/contract.test.ts"],
  },
  {
    name: "@fyrden/domain",
    reads: [...source.domain, "packages/domain/test/ci/cron.test.ts"],
  },
  {
    name: "@fyrden/testing",
    reads: [
      ...source.testing,
      "packages/testing/test/ci-corpus.test.ts",
      "packages/domain/test/ci/cron.test.ts",
      ...source.domain,
    ],
  },
  {
    name: "@fyrden/web",
    reads: [
      ...source.web,
      "apps/web/test/home.test.tsx",
      "docs/assets/social-preview.png",
      "apps/api/src/http/body.ts",
      "apps/api/test/fixtures/ci-sealed-box/sealed-box.json",
      ...source.adapters,
      ...source.domain,
      ...source.testing,
    ],
  },
];
const names = workspace.map(({ name }) => name);

function select(input: Partial<SelectionInput>): CiSelection {
  return selectCi({ event: "pull_request", paths: [], workspace, ...input });
}

const ALL_JOBS = {
  api: true,
  e2e: true,
  contract: true,
  interop: true,
  shuffleApi: true,
  shuffleAdapters: true,
};
const NO_JOBS = {
  api: false,
  coveragePackages: [],
  e2e: false,
  contract: false,
  interop: false,
  shuffleApi: false,
  shuffleAdapters: false,
  shuffleExtraSeeds: false,
};

function expectEverything(selection: CiSelection, shuffleExtraSeeds = true): void {
  expect(selection).toMatchObject({ ...ALL_JOBS, shuffleExtraSeeds });
  expect(selection.coveragePackages).toEqual(names.filter((name) => name !== "@fyrden/api"));
}

describe("selectCi", () => {
  it("runs static checks alone for documentation only", () => {
    const selection = select({ paths: ["docs/testing.md", "docs/operations/ci.md"] });
    expect(selection).toMatchObject(NO_JOBS);
    expect(selection.reason).toMatch(/documentation only/);
  });

  it("runs the demo's own tests alone for a change to the demo pipeline", () => {
    const selection = select({ paths: ["tools/demo/src/screens.ts"] });
    expect(selection).toMatchObject({ ...NO_JOBS, coveragePackages: ["@fyrden/demo"] });
  });

  it("runs static checks alone for the README's images, which no test reads", () => {
    const selection = select({
      paths: [
        "docs/assets/hero.gif",
        "docs/assets/screenshot-docs-dark.png",
        "docs/assets/logo.svg",
      ],
    });
    expect(selection).toMatchObject(NO_JOBS);
  });

  it("runs the web package's jobs for the social preview its build bundles", () => {
    const selection = select({ paths: ["docs/assets/social-preview.png"] });
    expect(selection).toMatchObject({ coveragePackages: ["@fyrden/web"], e2e: true, api: false });
  });

  it("runs every job when an asset is deleted", () => {
    expectEverything(
      select({ paths: ["docs/assets/hero.gif"], deletedPaths: ["docs/assets/hero.gif"] }),
    );
  });

  it.each([
    "README.md",
    "CONTRIBUTING.md",
    "SECURITY.md",
    "CODE_OF_CONDUCT.md",
    "AGENTS.md",
    "CLAUDE.md",
    "REVIEW.md",
  ])("runs static checks alone for %s, which no test reads", (path) => {
    expect(select({ paths: [path, "docs/testing.md"] })).toMatchObject(NO_JOBS);
  });

  it("still runs a package that explicitly names a root or docs Markdown file in its task inputs", () => {
    const withDocReader: PackageReads[] = workspace.map((pkg) =>
      pkg.name === "@fyrden/testing"
        ? { ...pkg, reads: [...pkg.reads, "SECURITY.md", "docs/operations/d1-schema.md"] }
        : pkg,
    );
    expect(
      select({ paths: ["SECURITY.md", "docs/operations/d1-schema.md"], workspace: withDocReader }),
    ).toMatchObject({
      ...NO_JOBS,
      coveragePackages: ["@fyrden/testing"],
    });
  });

  it("fails closed when a documentation Markdown file is deleted or renamed away", () => {
    const deletedDoc = select({
      paths: ["docs/operations/d1-schema.md"],
      deletedPaths: ["docs/operations/d1-schema.md"],
    });
    expectEverything(deletedDoc);
    expect(deletedDoc.reason).toMatch(/was deleted: every job/);

    const renamedDoc = select({
      paths: ["docs/operations/d1-schema.md", "docs/operations/d1.md"],
      deletedPaths: ["docs/operations/d1-schema.md"],
    });
    expectEverything(renamedDoc);
    expect(renamedDoc.reason).toMatch(/was deleted: every job/);

    const deletedRootDoc = select({
      paths: ["SECURITY.md"],
      deletedPaths: ["SECURITY.md"],
    });
    expectEverything(deletedRootDoc);
  });

  it("preserves deletion status from git diff when a Markdown file is deleted or renamed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fyrden-select-ci-git-"));
    const git = (args: string[]) =>
      run("git", args, {
        cwd: dir,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      });
    try {
      await git(["init", "-q"]);
      await mkdir(join(dir, "docs/operations"), { recursive: true });
      await writeFile(join(dir, "docs/operations/d1-schema.md"), "# schema\n");
      await writeFile(join(dir, "docs/testing.md"), "# testing\n");
      await git(["add", "."]);
      await git(["commit", "-q", "-m", "base"]);
      const base = (await git(["rev-parse", "HEAD"])).stdout.trim();

      await unlink(join(dir, "docs/operations/d1-schema.md"));
      await git(["add", "-A"]);
      await git(["commit", "-q", "-m", "delete doc"]);
      const deletedHead = (await git(["rev-parse", "HEAD"])).stdout.trim();

      const deletedEntries = changedEntries(base, deletedHead, dir);
      expect(deletedEntries).toEqual([{ path: "docs/operations/d1-schema.md", deleted: true }]);
      expectEverything(
        select({
          paths: deletedEntries.map(({ path }) => path),
          deletedPaths: deletedEntries.filter(({ deleted }) => deleted).map(({ path }) => path),
        }),
      );

      await rename(join(dir, "docs/testing.md"), join(dir, "docs/testing-v2.md"));
      await git(["add", "-A"]);
      await git(["commit", "-q", "-m", "rename doc"]);
      const renamedHead = (await git(["rev-parse", "HEAD"])).stdout.trim();

      const renamedEntries = changedEntries(deletedHead, renamedHead, dir);
      expect(renamedEntries).toEqual([
        { path: "docs/testing-v2.md", deleted: false },
        { path: "docs/testing.md", deleted: true },
      ]);
      expectEverything(
        select({
          paths: renamedEntries.map(({ path }) => path),
          deletedPaths: renamedEntries.filter(({ deleted }) => deleted).map(({ path }) => path),
        }),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([".coderabbit.yaml", ".coderabbit/review.md", ".coderabbit/rules/security.md"])(
    "runs testing coverage for policy file %s",
    (path) => {
      expect(select({ paths: [path] })).toMatchObject({
        ...NO_JOBS,
        coveragePackages: ["@fyrden/testing"],
      });
    },
  );

  it("runs the CI tools' tests for a change to the compatibility page their test checks", () => {
    const selection = select({ paths: ["docs/ci/compatibility.md"] });
    expect(selection.coveragePackages).toEqual(["@fyrden/ci-tools"]);
    expect(selection.reason).toBe("affected: @fyrden/ci-tools");
  });

  it("refuses a generated page mapped to a package the workspace lacks", () => {
    const small = workspace.filter(({ name }) => name !== "@fyrden/ci-tools");
    expect(() => select({ paths: ["docs/ci/compatibility.md"], workspace: small })).toThrow(
      /not in the workspace/,
    );
  });

  it("runs web coverage and end to end, not the API's jobs, for a web change", () => {
    const selection = select({ paths: ["apps/web/app/routes/home.tsx"] });
    expect(selection).toMatchObject({
      api: false,
      coveragePackages: ["@fyrden/web"],
      e2e: true,
      contract: false,
      interop: false,
      shuffleApi: false,
      shuffleAdapters: false,
    });
  });

  it("runs the API's coverage, shuffle and every integration tier for an API change", () => {
    const selection = select({ paths: ["apps/api/src/app.ts"] });
    expect(selection).toMatchObject({ ...ALL_JOBS, shuffleAdapters: false, coveragePackages: [] });
  });

  it("runs the API's jobs, not its dependencies', for a change to its tests alone", () => {
    const selection = select({ paths: ["apps/api/test/app.test.ts"] });
    expect(selection).toMatchObject({ ...ALL_JOBS, shuffleAdapters: false, coveragePackages: [] });
  });

  it("runs every package that names a file it reads outside its own package", () => {
    expect(select({ paths: ["apps/api/src/http/body.ts"] }).coveragePackages).toEqual([
      "@fyrden/web",
    ]);
    const fixture = select({ paths: ["apps/api/test/fixtures/ci-sealed-box/sealed-box.json"] });
    expect(fixture).toMatchObject({ api: true, coveragePackages: ["@fyrden/web"] });
  });

  it("runs every consumer of a shared package's source", () => {
    const selection = select({ paths: ["packages/domain/src/index.ts"] });
    expect(selection).toMatchObject({ ...ALL_JOBS, shuffleAdapters: true });
    expect(selection.coveragePackages).toEqual(
      names.filter((name) => !["@fyrden/api", "@fyrden/cli", "@fyrden/demo"].includes(name)),
    );
  });

  it("runs a shared package alone (and who names its tests) for a change to its tests", () => {
    const selection = select({ paths: ["packages/domain/test/ci/cron.test.ts"] });
    expect(selection).toMatchObject({
      ...NO_JOBS,
      coveragePackages: ["@fyrden/domain", "@fyrden/testing"],
    });
  });

  it("runs the testing package alone for a change to its own tests", () => {
    const selection = select({ paths: ["packages/testing/test/ci-corpus.test.ts"] });
    expect(selection).toMatchObject({ ...NO_JOBS, coveragePackages: ["@fyrden/testing"] });
  });

  it("runs the dependents a package's own turbo.json reaches through its transit node", () => {
    const selection = select({ paths: ["packages/domain/turbo.json"] });
    expect(selection.coveragePackages).toContain("@fyrden/web");
    expect(selection.api).toBe(true);
  });

  it("runs the adapters' shuffle guard, not the API's, for a change to the adapters' tests", () => {
    const selection = select({ paths: ["packages/adapters-cloudflare/test/r2.test.ts"] });
    expect(selection).toMatchObject({
      ...NO_JOBS,
      coveragePackages: ["@fyrden/adapters-cloudflare"],
      shuffleAdapters: true,
    });
  });

  it("runs both shuffle guards for an adapters source change", () => {
    const selection = select({ paths: ["packages/adapters-cloudflare/src/r2.ts"] });
    expect(selection).toMatchObject(ALL_JOBS);
  });

  it("runs the integration tiers for a change to their shared server helper", () => {
    const selection = select({ paths: ["tools/ci/e2e/wrangler-dev.ts"] });
    expect(selection).toMatchObject({ e2e: true, contract: true, interop: true, api: false });
    expect(selection.coveragePackages).toEqual(["@fyrden/ci-tools"]);
  });

  // Extra shuffle seeds: shared test code, and what the selector cannot place.
  it.each([
    ["pnpm-lock.yaml", false],
    ["pnpm-workspace.yaml", false],
    ["package.json", false],
    ["apps/web/package.json", false],
    ["turbo.json", false],
    ["tsconfig.base.json", false],
    ["biome.json", false],
    [".nvmrc", false],
    [".github/workflows/ci.yml", false],
    [".github/actions/setup/action.yml", false],
    ["packages/testing/src/unique-id.ts", true],
    ["packages/testing/bin/shuffle-guard.mjs", true],
    ["apps/api/migrations/org/0009_x.sql", false],
    ["apps/api/wrangler.jsonc", false],
    ["LICENSE", true],
    [".editorconfig", true],
    ["new-root-file.txt", true],
    ["tools/bench/path-finder/wide-30k.ts", true],
    ["docs/diagram.png", true],
  ])("runs every job when %s changed (extra shuffle seeds: %s)", (path, shuffleExtraSeeds) => {
    expectEverything(select({ paths: ["docs/testing.md", path] }), shuffleExtraSeeds);
  });

  it("keeps root Turbo config global but places a package's own", () => {
    expectEverything(select({ paths: ["turbo.json"] }), false);
    expect(select({ paths: ["packages/domain/turbo.json"] }).reason).toMatch(/^affected:/);
  });

  it("runs every job for a package path no coverage task reads (deleted or renamed away)", () => {
    const selection = select({ paths: ["apps/web/app/routes/old.tsx"] });
    expectEverything(selection);
    expect(selection.reason).toMatch(/read by no coverage task/);
  });

  it("runs every job outside pull requests and when nothing changed", () => {
    // Outside pull requests the nightly workflow runs whole shuffled passes.
    expectEverything(select({ event: "push", paths: ["docs/testing.md"] }), false);
    expectEverything(select({ event: "workflow_dispatch" }), false);
    expectEverything(select({ event: "schedule" }), false);
    expectEverything(select({ paths: [] }));
  });
});

describe("extra shuffle seeds", () => {
  it.each([
    "apps/api/src/queues/consumer.ts",
    "apps/api/src/do/base/outbox.ts",
    "apps/api/test/setup/global.ts",
    "apps/api/vitest.config.ts",
  ])("runs extra seeds for an order-sensitive API path: %s", (path) => {
    expect(select({ paths: [path] })).toMatchObject({ shuffleApi: true, shuffleExtraSeeds: true });
  });

  it("runs extra seeds for a Durable Object diff that touches an alarm or the outbox", () => {
    const paths = ["apps/api/src/do/RepoDO.ts"];
    expect(
      select({ paths, durableObjectLines: ["+    await this.ctx.storage.setAlarm(at);"] }),
    ).toMatchObject({ shuffleExtraSeeds: true });
    expect(select({ paths, durableObjectLines: ["-    this.outbox.flush();"] })).toMatchObject({
      shuffleExtraSeeds: true,
    });
    expect(
      select({ paths, durableObjectLines: ["+    return Response.json(body);"] }),
    ).toMatchObject({ shuffleApi: true, shuffleExtraSeeds: false });
  });

  it("runs extra seeds for order-sensitive paths among global ones, and not for the rest", () => {
    expect(select({ paths: [".github/workflows/ci.yml"] }).shuffleExtraSeeds).toBe(false);
    expect(select({ paths: ["pnpm-lock.yaml", "apps/api/src/queues/consumer.ts"] })).toMatchObject({
      ...ALL_JOBS,
      shuffleExtraSeeds: true,
    });
    expect(select({ paths: ["packages/testing/bin/shuffle-guard.mjs"] }).shuffleExtraSeeds).toBe(
      true,
    );
  });

  it("runs extra seeds when the selector cannot place a path", () => {
    expect(select({ paths: ["new-root-file.txt"] }).shuffleExtraSeeds).toBe(true);
    expect(select({ paths: ["pnpm-lock.yaml", "new-root-file.txt"] }).shuffleExtraSeeds).toBe(true);
    expect(
      select({ paths: [".github/workflows/ci.yml", "apps/web/app/routes/old.tsx"] })
        .shuffleExtraSeeds,
    ).toBe(true);
    expect(select({ paths: ["apps/web/app/routes/old.tsx"] }).shuffleExtraSeeds).toBe(true);
  });

  it("leaves out extra seeds for other API changes and when the API is unaffected", () => {
    expect(select({ paths: ["apps/api/src/app.ts"] })).toMatchObject({
      shuffleApi: true,
      shuffleExtraSeeds: false,
    });
    expect(
      select({ paths: ["packages/adapters-cloudflare/test/r2.test.ts"] }).shuffleExtraSeeds,
    ).toBe(false);
    expect(select({ paths: ["docs/testing.md"] }).shuffleExtraSeeds).toBe(false);
  });

  it("reads the lines a real diff adds and removes under the Durable Objects", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fyrden-select-ci-lines-"));
    const git = (args: string[]) =>
      run("git", args, {
        cwd: dir,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      });
    try {
      await git(["init", "-q"]);
      await mkdir(join(dir, "apps/api/src/do"), { recursive: true });
      await writeFile(join(dir, "apps/api/src/do/RepoDO.ts"), "keep\n--drop\n-- outbox row\n");
      await writeFile(join(dir, "apps/api/src/app.ts"), "setAlarm\n");
      await git(["add", "."]);
      await git(["commit", "-q", "-m", "base"]);
      await writeFile(join(dir, "apps/api/src/do/RepoDO.ts"), "keep\n++setAlarm(at)\n");
      await writeFile(join(dir, "apps/api/src/do/SqlDO.ts"), "-- outbox row\n");
      await writeFile(join(dir, "apps/api/src/app.ts"), "outbox\n");
      await git(["add", "."]);
      await git(["commit", "-q", "-m", "head"]);

      const lines = changedLines("HEAD^", "HEAD", "apps/api/src/do", dir);
      expect(lines).toEqual(["---drop", "--- outbox row", "+++setAlarm(at)", "+-- outbox row"]);
      expect(
        select({ paths: ["apps/api/src/do/RepoDO.ts"], durableObjectLines: lines })
          .shuffleExtraSeeds,
      ).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("outputLines", () => {
  it("gives every job a literal boolean, the packages as compact JSON and the shuffle shards", () => {
    const selection = select({ paths: ["apps/web/app/routes/home.tsx"] });
    expect(outputLines(selection)).toEqual([
      "api=false",
      "e2e=true",
      "contract=false",
      "interop=false",
      "shuffle-api=false",
      "shuffle-adapters=false",
      "shuffle-shards=[1]",
      "shuffle-passes=[1,2,3]",
      "has-packages=true",
      'coverage-packages=["@fyrden/web"]',
    ]);
  });

  it("splits the API's shuffle pass in four, and says when no package runs", () => {
    const lines = outputLines(select({ paths: ["apps/api/src/app.ts"] }));
    expect(lines).toContain("shuffle-shards=[1,2,3,4]");
    expect(lines).toContain("has-packages=false");
    expect(lines).toContain("coverage-packages=[]");
  });

  it("runs six shuffle seeds for an order-sensitive change and three otherwise", () => {
    expect(outputLines(select({ paths: ["apps/api/src/queues/consumer.ts"] }))).toContain(
      "shuffle-passes=[1,2,3,4,5,6]",
    );
    expect(outputLines(select({ paths: ["apps/api/src/app.ts"] }))).toContain(
      "shuffle-passes=[1,2,3]",
    );
  });

  it("runs only the first shuffle shard when the adapters alone need it", () => {
    const lines = outputLines(select({ paths: ["packages/adapters-cloudflare/test/r2.test.ts"] }));
    expect(lines).toEqual(
      expect.arrayContaining(["shuffle-api=false", "shuffle-adapters=true", "shuffle-shards=[1]"]),
    );
  });
});

describe("workspaceReads", () => {
  const task = (taskId: string, directory: string, inputs: string[], dependencies: string[]) => {
    const [pkg, name] = taskId.split("#") as [string, string];
    return {
      taskId,
      task: name,
      package: pkg,
      directory,
      command: "vitest run",
      inputs: Object.fromEntries(inputs.map((input) => [input, "hash"])),
      dependencies,
    };
  };

  it("collects a coverage task's inputs and those of every task it depends on", () => {
    const dryRun = {
      tasks: [
        task(
          "@fyrden/web#test:coverage",
          "apps/web",
          ["app/x.ts", "test/x.test.ts", "../api/src/http/body.ts"],
          ["@fyrden/web#transit"],
        ),
        task("@fyrden/web#transit", "apps/web", ["app/x.ts"], ["@fyrden/domain#transit"]),
        task("@fyrden/domain#transit", "packages/domain", ["src/index.ts"], []),
        task(
          "@fyrden/domain#test:coverage",
          "packages/domain",
          ["src/index.ts", "test/a.test.ts"],
          ["@fyrden/domain#transit"],
        ),
      ],
    };
    expect(workspaceReads(dryRun)).toEqual([
      {
        name: "@fyrden/domain",
        reads: ["packages/domain/src/index.ts", "packages/domain/test/a.test.ts"],
      },
      {
        name: "@fyrden/web",
        reads: [
          "apps/api/src/http/body.ts",
          "apps/web/app/x.ts",
          "apps/web/test/x.test.ts",
          "packages/domain/src/index.ts",
        ],
      },
    ]);
  });

  it("refuses a package with tests and no coverage script, which CI would never run", () => {
    const missing = { command: "<NONEXISTENT>" };
    const coverage = task("@fyrden/loadtest#test:coverage", "tools/loadtest", ["a.ts"], []);
    const test = task("@fyrden/loadtest#test", "tools/loadtest", ["a.ts"], []);
    expect(() => workspaceReads({ tasks: [{ ...coverage, ...missing }, test] })).toThrow(
      "@fyrden/loadtest has a test script and no test:coverage script",
    );
    expect(() => workspaceReads({ tasks: [{ ...coverage, ...missing }] })).toThrow(
      /unlisted @fyrden\/loadtest#test/,
    );
    const reads = [{ name: "@fyrden/loadtest", reads: ["tools/loadtest/a.ts"] }];
    expect(workspaceReads({ tasks: [coverage, test] })).toEqual(reads);
    expect(
      workspaceReads({
        tasks: [
          { ...coverage, ...missing },
          { ...test, ...missing },
        ],
      }),
    ).toEqual(reads);
  });

  it("refuses output of another shape, an unlisted dependency or a path outside the repository", () => {
    expect(() => workspaceReads({})).toThrow(/no tasks list/);
    expect(() => workspaceReads({ tasks: [] })).toThrow(/no coverage task/);
    expect(() => workspaceReads({ tasks: [{ taskId: "x#test:coverage" }] })).toThrow(
      /another shape/,
    );
    expect(() =>
      workspaceReads({
        tasks: [task("@fyrden/web#test:coverage", "apps/web", [], ["@fyrden/web#transit"])],
      }),
    ).toThrow(/unlisted @fyrden\/web#transit/);
    expect(() =>
      workspaceReads({
        tasks: [task("@fyrden/web#test:coverage", "apps/web", ["../../../etc/passwd"], [])],
      }),
    ).toThrow(/outside the repository/);
  });
});

describe("the real workspace graph", () => {
  let real: PackageReads[];
  beforeAll(async () => {
    const { stdout } = await run("pnpm", TURBO_DRY_RUN, {
      cwd: root,
      maxBuffer: 64 * 1024 * 1024,
    });
    real = workspaceReads(JSON.parse(stdout));
  });

  const affected = (...paths: string[]) =>
    selectCi({ event: "pull_request", paths, workspace: real });

  it("reports the API and web consumers of the domain package's source", () => {
    const selection = affected("packages/domain/src/index.ts");
    expect(selection).toMatchObject({ api: true, e2e: true, shuffleApi: true });
    expect(selection.coveragePackages).toEqual(
      expect.arrayContaining(["@fyrden/domain", "@fyrden/web", "@fyrden/testing"]),
    );
  });

  it("keeps a change to the domain package's tests out of the API's jobs", () => {
    const selection = affected("packages/domain/test/ci/cron.test.ts");
    expect(selection).toMatchObject({ api: false, e2e: false, shuffleApi: false });
    expect(selection.coveragePackages).toEqual(["@fyrden/domain", "@fyrden/testing"]);
  });

  it("keeps a change to the testing package's tests to that package", () => {
    expect(affected("packages/testing/test/ci-corpus.test.ts")).toMatchObject({
      ...NO_JOBS,
      coveragePackages: ["@fyrden/testing"],
    });
    expect(affected("packages/testing/vitest.config.ts").coveragePackages).toEqual([
      "@fyrden/testing",
    ]);
  });

  it("preserves exported testing helpers as coverage inputs", () => {
    const api = real.find(({ name }) => name === "@fyrden/api");
    expect(api?.reads).toContain("packages/git-core/testing/index.ts");
    const providers = real.find(({ name }) => name === "@fyrden/runner-providers");
    expect(providers?.reads).toContain("packages/runner-providers/testing/index.ts");
  });

  it("runs everything for shared testing source", () => {
    const selection = affected("packages/testing/src/index.ts");
    expect(selection).toMatchObject(ALL_JOBS);
    expect(selection.coveragePackages).toEqual(
      real.map(({ name }) => name).filter((name) => name !== "@fyrden/api"),
    );
  });

  it("runs the web app for the API file its tests name, and the hygiene guards for any source", () => {
    expect(affected("apps/api/src/http/body.ts")).toMatchObject({
      api: true,
      coveragePackages: ["@fyrden/testing", "@fyrden/web"],
    });
  });

  it("selects the CI tools for the API files its tests and suites read", () => {
    for (const path of [
      "apps/api/test/helpers/runner-proto.ts",
      "apps/api/src/runner/proto/messages.ts",
      "apps/api/src/ci/artifacts/runtime-token.ts",
    ]) {
      const selection = affected(path);
      expect(selection.api, path).toBe(true);
      expect(selection.coveragePackages, path).toContain("@fyrden/ci-tools");
    }
  });

  it("selects API and git-core coverage when pinned git build inputs change", () => {
    for (const path of ["tools/ci/interop/build-git.sh", "tools/ci/interop/git-versions.txt"]) {
      const selection = affected(path);
      expect(selection.api, path).toBe(true);
      expect(selection.interop, path).toBe(true);
      expect(selection.coveragePackages, path).toContain("@fyrden/git-core");
      expect(selection.coveragePackages, path).toContain("@fyrden/ci-tools");
    }
  });

  it("runs the load tests' package for a change to its tests", () => {
    const selection = affected("tools/loadtest/test/pkt-line.test.ts");
    expect(selection.coveragePackages).toContain("@fyrden/loadtest");
  });

  it("lists every workspace package with a coverage task", () => {
    expect(real.map(({ name }) => name)).toEqual(
      expect.arrayContaining(["@fyrden/api", "@fyrden/ci-tools", "@fyrden/testing", "@fyrden/web"]),
    );
  });
});
