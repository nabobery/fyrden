import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { createGitSandbox, type GitSandbox } from "@fyrden/testing/git-cli";
import { afterEach, describe, expect, it } from "vitest";
import { checkoutRelease } from "../../../packages/cli/src/commands/upgrade.ts";
import {
  checkReleaseBump,
  compatibilityChanges,
  ENVELOPE_FILE,
  latestReleaseTag,
  parseRelease,
  RELEASE_FILE,
} from "../src/check-release-bump.ts";

const run = promisify(execFile);
const script = resolve(import.meta.dirname, "../src/check-release-bump.ts");
const root = resolve(import.meta.dirname, "../../..");

const MIGRATION = "apps/api/migrations/org/0001_read_models.sql";
const DO_SCHEMA = "apps/api/src/do/schema/repo.ts";

const releaseFile = (n: number) =>
  `/**\n * The product release this checkout builds.\n */\nexport const FYRDEN_RELEASE = ${n};\n`;
const envelopeFile = (v: number, note = "") =>
  `${note}export const MAX_ENVELOPE_EVENTS = 1_000;\n\nexport const ENVELOPE_FORMAT = ${v};\n`;

describe("check-release-bump", () => {
  let sandbox: GitSandbox | undefined;
  afterEach(() => sandbox?.dispose());

  const dir = () => (sandbox as GitSandbox).dir;
  const git = (args: string[]) => (sandbox as GitSandbox).git(args);

  async function write(path: string, content: string) {
    const file = join(dir(), path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }

  async function commit(message: string) {
    await git(["add", "-A"]);
    await git(["commit", "-q", "--allow-empty", "-m", message]);
  }

  async function repo({ tagged = true } = {}) {
    sandbox = await createGitSandbox();
    await git(["init", "-q", "-b", "main"]);
    await write(RELEASE_FILE, releaseFile(1));
    await write(ENVELOPE_FILE, envelopeFile(1));
    await write(MIGRATION, "CREATE TABLE a (x);\n");
    await write("apps/api/migrations/org.expected.sql", "CREATE TABLE a (x);\n");
    await write(DO_SCHEMA, "export const repoSchema = [{ version: 1 }];\n");
    await write("README.md", "fyrden\n");
    await commit("release 1");
    if (tagged) await git(["tag", "release-1"]);
  }

  const check = () => checkReleaseBump("HEAD", dir());
  const cli = () => run(process.execPath, [script, "HEAD"], { cwd: dir() });

  it("passes with an explicit line before any release is tagged", async () => {
    await repo({ tagged: false });
    await write("apps/api/migrations/org/0002_more.sql", "CREATE TABLE b (x);\n");
    await commit("a migration");
    expect(check()).toEqual({ kind: "untagged" });
    const { stdout } = await cli();
    expect(stdout).toContain("no release-<N> tag yet");
  });

  it("passes a change that touches no schema, migration or envelope format", async () => {
    await repo();
    await write("README.md", "fyrden, changed\n");
    await write("apps/api/migrations/org.expected.sql", "-- reformatted\nCREATE TABLE a (x);\n");
    await write("apps/api/migrations/org/README.md", "notes\n");
    await write(ENVELOPE_FILE, envelopeFile(1, "// a note\n"));
    await commit("docs");
    expect(check()).toMatchObject({ kind: "passed", tag: "release-1", head: 1, changes: [] });
    const { stdout } = await cli();
    expect(stdout).toContain("latest tag release-1, 0 compatibility change(s)");
  });

  it.each([
    [
      "a D1 migration is added",
      () => write("apps/api/migrations/org/0002_more.sql", "CREATE TABLE b (x);\n"),
      "apps/api/migrations/org/0002_more.sql",
    ],
    [
      "a Durable Object schema is modified",
      () => write(DO_SCHEMA, "export const repoSchema = [{ version: 1 }, { version: 2 }];\n"),
      DO_SCHEMA,
    ],
    [
      "the event envelope format changes",
      () => write(ENVELOPE_FILE, envelopeFile(2)),
      `${ENVELOPE_FILE}: ENVELOPE_FORMAT 1 -> 2`,
    ],
  ])("fails when %s without a release bump", async (_, change, reported) => {
    await repo();
    await change();
    await commit("compatibility change");
    expect(check()).toMatchObject({ kind: "refused", changes: [reported] });
    await expect(cli()).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringMatching(
        new RegExp(
          `changed since release-1: ${reported.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}[\\s\\S]*set FYRDEN_RELEASE to 2`,
        ),
      ),
    });
  });

  it.each([
    ["deleted", () => git(["rm", "-q", MIGRATION])],
    ["renamed", () => git(["mv", MIGRATION, "apps/api/migrations/org/0001_renamed.sql"])],
  ])("fails when a released migration is %s without a release bump", async (_, change) => {
    await repo();
    await change();
    await commit("migration");
    expect(check()).toMatchObject({
      kind: "refused",
      changes: expect.arrayContaining([MIGRATION]),
    });
  });

  it("passes the tagged commit itself, and ignores a branch named like a release", async () => {
    await repo();
    await git(["branch", "release-5"]);
    expect(check()).toMatchObject({ kind: "passed", tag: "release-1", head: 1, changes: [] });
  });

  it("names the missing history when head shares no commit with the tag", async () => {
    await repo();
    await git(["checkout", "-q", "--orphan", "unrelated"]);
    await commit("unrelated");
    expect(check).toThrow(/share no commit/);
    expect(() => compatibilityChanges("refs/tags/release-1", "no-such-ref", dir())).toThrow(
      /Not a valid object name/,
    );
  });

  it("passes a schema change that comes with FYRDEN_RELEASE 2", async () => {
    await repo();
    await write("apps/api/migrations/org/0002_more.sql", "CREATE TABLE b (x);\n");
    await write(ENVELOPE_FILE, envelopeFile(2));
    await write(RELEASE_FILE, releaseFile(2));
    await commit("release 2");
    expect(check()).toMatchObject({ kind: "passed", released: 1, head: 2 });
    await cli();
  });

  it("passes a bump to the next release without a schema change", async () => {
    await repo();
    await write(RELEASE_FILE, releaseFile(2));
    await commit("release 2");
    expect(check()).toMatchObject({ kind: "passed", head: 2, changes: [] });
  });

  it("refuses FYRDEN_RELEASE skipping a release, with or without a schema change", async () => {
    await repo();
    await write(RELEASE_FILE, releaseFile(3));
    await commit("release 3");
    expect(check()).toMatchObject({ kind: "refused", head: 3 });
    await write("apps/api/migrations/org/0002_more.sql", "CREATE TABLE b (x);\n");
    await commit("a migration");
    await expect(cli()).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("FYRDEN_RELEASE is 3, but the latest release is release-1"),
    });
  });

  it("compares the release tags as numbers, not names", async () => {
    await repo();
    for (const n of [2, 10, 9]) {
      await write(RELEASE_FILE, releaseFile(n));
      await commit(`release ${n}`);
      await git(["tag", `release-${n}`]);
    }
    await git(["tag", "release-11-rc", "release-1"]);
    await git(["tag", "release-012", "release-1"]);
    await git(["tag", "-a", "-m", "release 9", "release-annotated", "release-9"]);
    expect(latestReleaseTag(dir())).toEqual({ tag: "release-10", release: 10 });
  });

  it("refuses a tag on a commit that names another release", async () => {
    await repo({ tagged: false });
    await git(["tag", "release-2"]);
    expect(check()).toMatchObject({
      kind: "refused",
      reason: expect.stringContaining("release-2 names a commit whose FYRDEN_RELEASE is 1"),
    });
  });

  it("follows an annotated tag to its commit", async () => {
    await repo({ tagged: false });
    await git(["tag", "-a", "-m", "release 1", "release-1"]);
    await write(DO_SCHEMA, "export const repoSchema = [{ version: 1 }, { version: 2 }];\n");
    await commit("schema");
    expect(check()).toMatchObject({ kind: "refused", changes: [DO_SCHEMA] });
  });

  it("counts a change made before the tag only if the tagged release lacks it", async () => {
    await repo();
    await write("apps/api/migrations/org/0002_more.sql", "CREATE TABLE b (x);\n");
    await write(RELEASE_FILE, releaseFile(2));
    await commit("release 2");
    await git(["tag", "release-2"]);
    await write("README.md", "after release 2\n");
    await commit("docs");
    expect(check()).toMatchObject({ kind: "passed", tag: "release-2", changes: [] });
  });

  it("does not count what a release tagged after the branch left main gained", async () => {
    await repo();
    await git(["checkout", "-q", "-b", "pr"]);
    await write("README.md", "pr\n");
    await commit("pr docs");
    await git(["checkout", "-q", "main"]);
    await write("apps/api/migrations/org/0002_more.sql", "CREATE TABLE b (x);\n");
    await write(ENVELOPE_FILE, envelopeFile(2));
    await write(RELEASE_FILE, releaseFile(2));
    await commit("release 2");
    await git(["tag", "release-2"]);
    expect(checkReleaseBump("pr", dir())).toMatchObject({
      kind: "passed",
      tag: "release-2",
      head: 1,
      changes: [],
    });
  });

  it("refuses a schema change on a branch behind the latest release", async () => {
    await repo();
    await git(["checkout", "-q", "-b", "pr"]);
    await write(DO_SCHEMA, "export const repoSchema = [{ version: 1 }, { version: 2 }];\n");
    await write(RELEASE_FILE, releaseFile(2));
    await commit("pr schema");
    await git(["checkout", "-q", "main"]);
    await write(RELEASE_FILE, releaseFile(2));
    await commit("release 2");
    await git(["tag", "release-2"]);
    expect(checkReleaseBump("pr", dir())).toMatchObject({
      kind: "refused",
      tag: "release-2",
      changes: [DO_SCHEMA],
      reason: expect.stringContaining("update the branch first if it is behind release-2"),
    });
  });

  it("refuses a release number below the latest tag it contains", async () => {
    await repo();
    await write("apps/api/migrations/org/0002_more.sql", "CREATE TABLE b (x);\n");
    await write(RELEASE_FILE, releaseFile(2));
    await commit("release 2");
    await git(["tag", "release-2"]);
    await write(RELEASE_FILE, releaseFile(1));
    await commit("back to 1");
    expect(check()).toMatchObject({
      kind: "refused",
      tag: "release-2",
      head: 1,
      changes: [],
      reason: expect.stringContaining("FYRDEN_RELEASE is 1, but HEAD contains release-2"),
    });
  });

  it("passes a lower release number on a branch that left main before the tag", async () => {
    await repo();
    await git(["checkout", "-q", "-b", "docs"]);
    await write("README.md", "docs\n");
    await commit("docs");
    await git(["checkout", "-q", "main"]);
    await write(RELEASE_FILE, releaseFile(2));
    await commit("release 2");
    await git(["tag", "release-2"]);
    expect(checkReleaseBump("docs", dir())).toMatchObject({
      kind: "passed",
      tag: "release-2",
      head: 1,
      changes: [],
    });
  });

  it("refuses a release.ts upgrade could not read", async () => {
    await repo();
    await write(RELEASE_FILE, "export const FYRDEN_RELEASE = 1; // one\n");
    await commit("comment");
    expect(check).toThrow(/must hold only a doc comment/);
  });

  it("refuses to pass when the envelope format is no longer where it watches", async () => {
    await repo();
    await write(ENVELOPE_FILE, "export const ENVELOPE_FORMAT: number = 1;\n");
    await commit("moved");
    expect(check).toThrow(
      /must declare ENVELOPE_FORMAT on exactly one line, as `export const ENVELOPE_FORMAT = <n>;`, but it is declared as `export const ENVELOPE_FORMAT: number = 1;`/,
    );
  });

  it("refuses to pass when the only envelope format declaration is not the plain form", async () => {
    await repo();
    await write(ENVELOPE_FILE, envelopeFile(1).replace("= 1;", "= 2 as const;"));
    await commit("format 2 as const");
    expect(check).toThrow(/but it is declared as `export const ENVELOPE_FORMAT = 2 as const;`/);
  });

  it("refuses to pass when the envelope format is gone", async () => {
    await repo();
    await write(ENVELOPE_FILE, "export const MAX_ENVELOPE_EVENTS = 1_000;\n");
    await commit("removed");
    expect(check).toThrow(/on exactly one line, .* but it is declared 0 times/);
  });

  it("refuses to pass when a stale envelope format declaration sits beside the live one", async () => {
    await repo();
    await write(ENVELOPE_FILE, envelopeFile(2, "/*\nexport const ENVELOPE_FORMAT = 1;\n*/\n"));
    await commit("format 2, old line kept in a comment");
    expect(check).toThrow(/on exactly one line, .* but it is declared 2 times/);
  });

  it("refuses to pass when a stale plain declaration in a comment hides an annotated live one", async () => {
    await repo();
    await write(
      ENVELOPE_FILE,
      "/*\nexport const ENVELOPE_FORMAT = 1;\n*/\nexport const ENVELOPE_FORMAT: number = 2;\n",
    );
    await commit("format 2, annotated, old line kept in a comment");
    expect(check).toThrow(/on exactly one line, .* but it is declared 2 times/);
  });

  it.each([
    ["split across lines", "export const\n  ENVELOPE_FORMAT = 2;\n"],
    ["exported through an alias", "const F = 2;\nexport { F as ENVELOPE_FORMAT };\n"],
  ])(
    "refuses to pass when a stale plain declaration in a comment hides one %s",
    async (_, live) => {
      await repo();
      await write(ENVELOPE_FILE, `/*\nexport const ENVELOPE_FORMAT = 1;\n*/\n${live}`);
      await commit("format 2, old line kept in a comment");
      expect(check).toThrow(/on exactly one line, .* but it is declared 2 times/);
    },
  );

  it("quotes a single declaration split across lines on one line", async () => {
    await repo();
    await write(ENVELOPE_FILE, "export const\n  ENVELOPE_FORMAT = 2;\n");
    await commit("format 2, split");
    expect(check).toThrow(/but it is declared as `export const ENVELOPE_FORMAT = 2;`/);
  });

  it("reads release.ts as fyrden upgrade does", async () => {
    const real = await readFile(join(root, RELEASE_FILE), "utf8");
    expect(parseRelease(real)).toBe(await checkoutRelease(root));
    sandbox = await createGitSandbox();
    for (const text of [
      releaseFile(7),
      "export const FYRDEN_RELEASE = 7;",
      "\r\nexport const FYRDEN_RELEASE = 7;\r\n",
      "export const FYRDEN_RELEASE = 07;\n",
      "export const FYRDEN_RELEASE = 0;\n",
      "export const FYRDEN_RELEASE = 7; // seven\n",
      "/* unterminated\nexport const FYRDEN_RELEASE = 7;\n",
      "// line\nexport const FYRDEN_RELEASE = 7;\n",
      "export const FYRDEN_RELEASE = 7;\nexport const OTHER = 1;\n",
    ]) {
      await write(RELEASE_FILE, text);
      const upgrade = await checkoutRelease(dir()).catch(() => undefined);
      expect(parseRelease(text), JSON.stringify(text)).toBe(upgrade);
    }
  });

  it("watches the envelope format this repository defines", async () => {
    const text = await readFile(join(root, ENVELOPE_FILE), "utf8");
    const declarations = [
      ...text.matchAll(/\b(?:(?:const|let|var)\s+|as\s+)ENVELOPE_FORMAT\b/g),
    ].map(([match]) => match);
    expect(declarations).toEqual(["const ENVELOPE_FORMAT"]);
    expect(text).toMatch(/^export const ENVELOPE_FORMAT = [0-9]+;$/m);
  });
});
