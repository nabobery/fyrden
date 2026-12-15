import { execFile } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { createGitSandbox, type GitSandbox } from "@fyrden/testing/git-cli";
import { afterEach, describe, expect, it } from "vitest";
import { changedMigrations, misnumberedMigrations } from "../src/check-migrations.ts";

const run = promisify(execFile);
const script = resolve(import.meta.dirname, "../src/check-migrations.ts");
const author = ["-c", "user.name=Fyrden Test", "-c", "user.email=test@fyrden.invalid"];

const RELEASED = "apps/api/migrations/org/0001_read_models.sql";

describe("check-migrations", () => {
  let sandbox: GitSandbox | undefined;
  afterEach(() => sandbox?.dispose());

  async function write(path: string, content: string) {
    const file = join((sandbox as GitSandbox).dir, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }

  async function commit(message: string) {
    const git = (sandbox as GitSandbox).git.bind(sandbox);
    await git(["add", "-A"]);
    await git([...author, "commit", "-q", "-m", message]);
  }

  async function repo() {
    sandbox = await createGitSandbox();
    await sandbox.git(["init", "-q", "-b", "main"]);
    await write(RELEASED, "CREATE TABLE a (x);\n");
    await write("apps/api/migrations/directory/0001_init.sql", "CREATE TABLE b (x);\n");
    await write("apps/api/migrations/org.expected.sql", "-- table a\nCREATE TABLE a (x);\n");
    await commit("base");
    await sandbox.git(["checkout", "-q", "-b", "pr"]);
  }

  const check = () => changedMigrations("main", "pr", (sandbox as GitSandbox).dir);

  const misnumbered = () => misnumberedMigrations("main", "pr", (sandbox as GitSandbox).dir);

  async function onMain(path: string) {
    const git = (sandbox as GitSandbox).git.bind(sandbox);
    await git(["checkout", "-q", "main"]);
    await write(path, "CREATE TABLE d (x);\n");
    await commit("main migration");
    await git(["checkout", "-q", "pr"]);
  }

  it("passes a pull request that only adds migrations and updates the expected schemas", async () => {
    await repo();
    await write("apps/api/migrations/org/0002_more.sql", "CREATE TABLE c (x);\n");
    await write(
      "apps/api/migrations/org.expected.sql",
      "-- table a\nCREATE TABLE a (x);\n\n-- table c\nCREATE TABLE c (x);\n",
    );
    await commit("add a migration");
    expect(await check()).toEqual([]);
    expect(misnumbered()).toEqual([]);
    const { stdout } = await run(process.execPath, [script, "main", "pr"], {
      cwd: (sandbox as GitSandbox).dir,
    });
    expect(stdout).toContain("no released migration changed");
  });

  it.each([
    ["modified", () => write(RELEASED, "CREATE TABLE a (x, y);\n"), "modified"],
    ["deleted", () => rm(join((sandbox as GitSandbox).dir, RELEASED)), "deleted"],
    [
      "renamed",
      () =>
        (sandbox as GitSandbox).git(["mv", RELEASED, "apps/api/migrations/org/0001_renamed.sql"]),
      "deleted",
    ],
  ])("fails a pull request in which a released migration is %s", async (_, change, status) => {
    await repo();
    await change();
    await commit("change a released migration");
    expect(await check()).toEqual([{ path: RELEASED, status }]);
    await expect(
      run(process.execPath, [script, "main", "pr"], { cwd: (sandbox as GitSandbox).dir }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(`${RELEASED} was ${status}`),
    });
  });

  it("judges the whole pull request, not only its last commit", async () => {
    await repo();
    await write(RELEASED, "CREATE TABLE a (x, y);\n");
    await commit("edit");
    await write("apps/api/migrations/org/0002_more.sql", "CREATE TABLE c (x);\n");
    await commit("add");
    expect(await check()).toEqual([{ path: RELEASED, status: "modified" }]);
  });

  it("does not count what main gained as changed, but refuses a number main has taken since", async () => {
    await repo();
    await write("apps/api/migrations/org/0002_on_pr.sql", "CREATE TABLE c (x);\n");
    await commit("pr migration");
    await onMain("apps/api/migrations/org/0002_on_main.sql");
    expect(await check()).toEqual([]);
    expect(misnumbered()).toEqual([
      {
        path: "apps/api/migrations/org/0002_on_pr.sql",
        reason: "0002 is not above 0002, the highest on the base branch",
      },
    ]);
    await expect(
      run(process.execPath, [script, "main", "pr"], { cwd: (sandbox as GitSandbox).dir }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringMatching(
        /org\/0002_on_pr\.sql: 0002 is not above 0002[\s\S]*Update the branch[\s\S]*renumber/,
      ),
    });
  });

  it("passes a number above one main gained since the pull request branched", async () => {
    await repo();
    await write("apps/api/migrations/org/0003_on_pr.sql", "CREATE TABLE c (x);\n");
    await commit("pr migration");
    await onMain("apps/api/migrations/org/0002_on_main.sql");
    expect(misnumbered()).toEqual([]);
  });

  it("refuses a number that fills a gap below the highest on main", async () => {
    await repo();
    await onMain("apps/api/migrations/directory/0053_on_main.sql");
    await write("apps/api/migrations/directory/0052_x.sql", "CREATE TABLE c (x);\n");
    await commit("pr migration");
    expect(misnumbered()).toEqual([
      {
        path: "apps/api/migrations/directory/0052_x.sql",
        reason: "0052 is not above 0053, the highest on the base branch",
      },
    ]);
  });

  it("compares numbers, not names, and each database on its own", async () => {
    await repo();
    await onMain("apps/api/migrations/org/0009_on_main.sql");
    await write("apps/api/migrations/org/10_unpadded.sql", "CREATE TABLE c (x);\n");
    await write("apps/api/migrations/org/9_unpadded.sql", "CREATE TABLE e (x);\n");
    await write("apps/api/migrations/directory/0002_lower_than_org.sql", "CREATE TABLE f (x);\n");
    await commit("pr migrations");
    expect(misnumbered()).toEqual([
      {
        path: "apps/api/migrations/org/9_unpadded.sql",
        reason: "9 is not above 0009, the highest on the base branch",
      },
    ]);
  });

  it("refuses one number used by two added migrations", async () => {
    await repo();
    await write("apps/api/migrations/org/0002_a.sql", "CREATE TABLE c (x);\n");
    await write("apps/api/migrations/org/0002_b.sql", "CREATE TABLE d (x);\n");
    await commit("pr migrations");
    expect(misnumbered()).toEqual([
      {
        path: "apps/api/migrations/org/0002_b.sql",
        reason: "0002 is also the number of 0002_a.sql",
      },
    ]);
  });

  it("accepts any first number in a directory main does not have", async () => {
    await repo();
    await write("apps/api/migrations/audit/0000_init.sql", "CREATE TABLE c (x);\n");
    await write("apps/api/migrations/audit.expected.sql", "CREATE TABLE c (x);\n");
    await commit("new database");
    expect(misnumbered()).toEqual([]);
  });

  it("refuses an added migration without a number, and ignores files wrangler does not run", async () => {
    await repo();
    await write("apps/api/migrations/org/more.sql", "CREATE TABLE c (x);\n");
    await write("apps/api/migrations/org/README.md", "notes\n");
    await commit("pr migrations");
    expect(misnumbered()).toEqual([
      { path: "apps/api/migrations/org/more.sql", reason: "its name does not start with a number" },
    ]);
  });
});
