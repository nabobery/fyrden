// The files a commit changes (against its first parent, or the empty tree
// for a root commit) and the files of a `base...head` comparison, through
// REST and MCP, with pages pinned to the commits they started with.
import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { beforeEach, describe, expect, inject, it } from "vitest";
import { api, json, user, type Who } from "./helpers/api.js";
import { callTool } from "./helpers/mcp.js";
import { principalWithToken, scopedToken } from "./helpers/principals.js";
import { type PushTarget, postPush, pushTarget } from "./helpers/push.js";
import { pushBody, ZERO } from "./helpers/push-fixtures.js";

type File = {
  sha: string;
  filename: string;
  previous_filename?: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
  patch_omitted?: string;
  approximate?: boolean;
};
type CommitFiles = {
  base_sha: string | null;
  head_sha: string;
  files: File[];
  truncated: boolean;
  next_cursor: string | null;
  code?: string;
};
type CompareFiles = Omit<CommitFiles, "base_sha"> & { base_sha: string; merge_base_sha: string };

const fx = inject("pushFixtures");
const BIG = "x".repeat(1024 * 1024 + 1);

let owner: Who;
let repo: { id: string; name: string };
let path: string;
let root: string;
let featureHead: string;
let mainHead: string;

const commit = async (branch: string, changes: Record<string, unknown>[]) => {
  const made = await json<{ commit: { sha: string } }>(
    api("POST", `${path}/file-commits`, owner.token, { branch, message: "change", changes }),
  );
  expect(made.status).toBe(201);
  return made.body.commit.sha;
};

async function branchAt(name: string, sha: string) {
  const target: PushTarget = {
    repo: { id: repo.id, name: repo.name, stub: env.REPO.getByName(repo.id) },
    owner: {
      principalId: owner.principalId,
      token: await scopedToken(owner.principalId, [], "git"),
    },
    path: `/${owner.handle}/${repo.name}.git`,
  };
  const pushed = await postPush(
    target,
    pushBody([{ old: ZERO, new: sha, ref: `refs/heads/${name}` }], { pack: fx.packEmpty }),
  );
  expect(pushed.report).toContain(`ok refs/heads/${name}\n`);
}

const commitFiles = (ref: string, query = "", token = owner.token) =>
  json<CommitFiles>(api("GET", `${path}/commits/${ref}/files${query}`, token));
const compareFiles = (basehead: string, query = "", token = owner.token) =>
  json<CompareFiles>(api("GET", `${path}/compare/${basehead}/files${query}`, token));

const summary = (files: readonly File[]) =>
  files.map((f) => [f.filename, f.status, f.previous_filename ?? null]);

/** The changes `featureHead` makes to `root`, in path order. */
const FEATURE_CHANGES = [
  ["a.txt", "modified", null],
  ["b.txt", "removed", null],
  ["big.txt", "added", null],
  ["bin.dat", "added", null],
  ["dir/d.txt", "renamed", "dir/c.txt"],
  ["new.txt", "added", null],
  ["run.sh", "changed", null],
];

beforeEach(async () => {
  owner = await user();
  repo = (
    await json<{ id: string; name: string }>(
      api("POST", "/user/repos", owner.token, { name: uniqueId("r") }),
    )
  ).body;
  path = `/repos/${owner.handle}/${repo.name}`;
  root = await commit("main", [
    { path: "a.txt", content: "one\ntwo\nthree\n" },
    { path: "b.txt", content: "bye\n" },
    { path: "dir/c.txt", content: "moving\n" },
    { path: "run.sh", content: "echo hi\n" },
  ]);
  await branchAt("feature", root);
  featureHead = await commit("feature", [
    { path: "a.txt", content: "one\nTWO\nthree\nfour\n" },
    { path: "b.txt", delete: true },
    { path: "dir/c.txt", delete: true },
    { path: "dir/d.txt", content: "moving\n" },
    { path: "new.txt", content: "hello\n" },
    { path: "bin.dat", content: btoa("a\u0000b"), encoding: "base64" },
    { path: "big.txt", content: BIG },
    { path: "run.sh", content: "echo hi\n", mode: "executable" },
  ]);
  mainHead = await commit("main", [{ path: "z.txt", content: "base only\n" }]);
});

describe("a commit's files", () => {
  it("lists a root commit's files as added, from no base", async () => {
    const page = await commitFiles(root);
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({
      base_sha: null,
      head_sha: root,
      truncated: false,
      next_cursor: null,
    });
    expect(summary(page.body.files)).toEqual([
      ["a.txt", "added", null],
      ["b.txt", "added", null],
      ["dir/c.txt", "added", null],
      ["run.sh", "added", null],
    ]);
    expect(page.body.files[0]).toMatchObject({
      additions: 3,
      deletions: 0,
      changes: 3,
      patch: "@@ -0,0 +1,3 @@\n+one\n+two\n+three\n",
    });
  });

  it("lists a commit's changes against its parent: patches, diffstats, renames, modes, binary and large files", async () => {
    const page = await commitFiles("feature");
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({ base_sha: root, head_sha: featureHead, truncated: false });
    expect(summary(page.body.files)).toEqual(FEATURE_CHANGES);
    const byName = new Map(page.body.files.map((f) => [f.filename, f]));
    expect(byName.get("a.txt")).toMatchObject({
      additions: 2,
      deletions: 1,
      changes: 3,
      patch: "@@ -1,3 +1,4 @@\n one\n-two\n+TWO\n three\n+four\n",
    });
    expect(byName.get("b.txt")).toMatchObject({
      deletions: 1,
      changes: 1,
      patch: "@@ -1 +0,0 @@\n-bye\n",
    });
    expect(byName.get("bin.dat")).toMatchObject({ patch_omitted: "binary", changes: 0 });
    expect(byName.get("big.txt")).toMatchObject({ patch_omitted: "too_large" });
    expect(byName.get("big.txt")?.patch).toBeUndefined();
    expect(byName.get("dir/d.txt")).toMatchObject({ additions: 0, deletions: 0, changes: 0 });
    expect(byName.get("dir/d.txt")?.patch).toBeUndefined();
    expect(byName.get("run.sh")).toMatchObject({ additions: 0, deletions: 0 });
    expect(byName.get("run.sh")?.patch).toBeUndefined();
  });

  it("names a branch with a slash percent-encoded", async () => {
    await branchAt("topic/x", featureHead);
    const slashed = await commitFiles("topic%2Fx");
    expect(slashed.status).toBe(200);
    expect(slashed.body).toEqual((await commitFiles("feature")).body);
  });

  it("compares a merge commit with its first parent", async () => {
    const opened = await api("POST", `${path}/pulls`, owner.token, {
      title: "Change",
      head: "feature",
      base: "main",
    });
    expect(opened.status).toBe(201);
    const merged = await json<{ sha: string }>(
      api("PUT", `${path}/pulls/1/merge`, owner.token, { merge_method: "merge" }),
    );
    expect(merged.status).toBe(200);
    const page = await commitFiles(merged.body.sha);
    expect(page.status).toBe(200);
    expect(page.body.base_sha).toBe(mainHead);
    // The first parent is the base: the merge brings the feature's changes, not the base's.
    expect(summary(page.body.files)).toEqual(FEATURE_CHANGES);
  });

  it("keeps the commit it started with across pages though the branch moves", async () => {
    const all = await commitFiles("feature");
    const first = await commitFiles("feature", "?per_page=3");
    expect(summary(first.body.files)).toEqual(FEATURE_CHANGES.slice(0, 3));
    const cursor = first.body.next_cursor as string;
    expect(cursor).toEqual(expect.any(String));
    await commit("feature", [{ path: "late.txt", content: "late\n" }]);
    const second = await commitFiles("feature", `?per_page=3&cursor=${cursor}`);
    expect(second.body).toMatchObject({ base_sha: root, head_sha: featureHead });
    const third = await commitFiles("feature", `?per_page=3&cursor=${second.body.next_cursor}`);
    expect(third.body.next_cursor).toBeNull();
    expect([...first.body.files, ...second.body.files, ...third.body.files]).toEqual(
      all.body.files,
    );
    expect(summary((await commitFiles("feature")).body.files)).toEqual([
      ["late.txt", "added", null],
    ]);
  });

  it("refuses a cursor it did not give", async () => {
    const forged = (text: string) => btoa(text).replaceAll("=", "");
    for (const cursor of [
      "not-a-cursor",
      forged(`c ${"0".repeat(40)} 1`),
      forged(`c ${featureHead} 0`),
      forged(`c ${featureHead.toUpperCase()} 1`),
      forged(`m ${root} ${featureHead} 1`),
    ]) {
      const page = await commitFiles("feature", `?cursor=${cursor}`);
      expect({ cursor, status: page.status, code: page.body.code }).toEqual({
        cursor,
        status: 422,
        code: "invalid_cursor",
      });
    }
  });

  it("answers 404 for a ref the repository does not have", async () => {
    const missing = await commitFiles("nope");
    expect(missing).toMatchObject({ status: 404, body: { code: "ref_not_found" } });
  });
});

describe("a comparison's files", () => {
  it("lists what head changed since the merge base, as the pull request lists it", async () => {
    const page = await compareFiles("main...feature");
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({
      base_sha: mainHead,
      merge_base_sha: root,
      head_sha: featureHead,
      truncated: false,
      next_cursor: null,
    });
    expect(summary(page.body.files)).toEqual(FEATURE_CHANGES);
    const opened = await api("POST", `${path}/pulls`, owner.token, {
      title: "Change",
      head: "feature",
      base: "main",
    });
    expect(opened.status).toBe(201);
    const pull = await json<{ files: File[] }>(api("GET", `${path}/pulls/1/files`, owner.token));
    expect(page.body.files).toEqual(pull.body.files);
  });

  it("lists a head ahead of its base, and none for a head behind or identical", async () => {
    const ahead = await compareFiles(`${root}...feature`);
    expect(ahead.body).toMatchObject({ base_sha: root, merge_base_sha: root });
    expect(summary(ahead.body.files)).toEqual(FEATURE_CHANGES);
    const behind = await compareFiles(`main...${root}`);
    expect(behind.body).toMatchObject({ base_sha: mainHead, merge_base_sha: root, head_sha: root });
    expect(behind.body.files).toEqual([]);
    const identical = await compareFiles("main...main");
    expect(identical.body).toMatchObject({
      base_sha: mainHead,
      merge_base_sha: mainHead,
      head_sha: mainHead,
      files: [],
      next_cursor: null,
    });
  });

  it("names a branch with a slash percent-encoded", async () => {
    await branchAt("topic/x", featureHead);
    const slashed = await compareFiles("main...topic%2Fx");
    expect(slashed.status).toBe(200);
    expect(slashed.body).toEqual((await compareFiles("main...feature")).body);
  });

  it("refuses a comparison without three dots", async () => {
    for (const basehead of ["main..feature", "main", "...feature", "main..."]) {
      const refused = await compareFiles(basehead);
      expect({ basehead, ...refused }).toMatchObject({
        basehead,
        status: 422,
        body: { code: "invalid_basehead" },
      });
    }
  });

  it("keeps the commits it started with across pages though both branches move", async () => {
    const all = await compareFiles("main...feature");
    const first = await compareFiles("main...feature", "?per_page=4");
    expect(first.body.files).toHaveLength(4);
    await commit("feature", [{ path: "late.txt", content: "late\n" }]);
    await commit("main", [{ path: "later.txt", content: "later\n" }]);
    const rest = await compareFiles("main...feature", `?cursor=${first.body.next_cursor}`);
    expect(rest.body).toMatchObject({
      base_sha: mainHead,
      merge_base_sha: root,
      head_sha: featureHead,
      next_cursor: null,
    });
    expect([...first.body.files, ...rest.body.files]).toEqual(all.body.files);
  });

  it("refuses a cursor it did not give", async () => {
    const forged = (text: string) => btoa(text).replaceAll("=", "");
    for (const cursor of [
      forged(`m ${"0".repeat(40)} ${featureHead} 1`),
      forged(`m ${mainHead} ${featureHead}`),
      forged(`c ${featureHead} 1`),
    ]) {
      const page = await compareFiles("main...feature", `?cursor=${cursor}`);
      expect({ cursor, status: page.status, code: page.body.code }).toEqual({
        cursor,
        status: 422,
        code: "invalid_cursor",
      });
    }
  });
});

describe("a comparison of unrelated histories", () => {
  it("is refused: there is no merge base to compare from", async () => {
    const target = await pushTarget();
    const pushed = await postPush(
      target,
      pushBody([{ old: ZERO, new: fx.c2, ref: "refs/heads/main" }], { pack: fx.packC2 }),
    );
    expect(pushed.report).toContain("ok refs/heads/main\n");
    const orphan = await postPush(
      target,
      pushBody([{ old: ZERO, new: fx.orphan, ref: "refs/heads/orphan" }], {
        pack: fx.packOrphanThinOnC2,
      }),
    );
    expect(orphan.report).toContain("ok refs/heads/orphan\n");
    const pat = await scopedToken(target.owner.principalId, [], "pat");
    const base = `${target.path.slice(0, -".git".length)}`;
    const refused = await json<{ code: string }>(
      api("GET", `/repos${base}/compare/main...orphan/files`, pat),
    );
    expect(refused).toMatchObject({ status: 422, body: { code: "no_merge_base" } });
    const rooted = await json<CommitFiles>(api("GET", `/repos${base}/commits/orphan/files`, pat));
    expect(rooted.body).toMatchObject({ base_sha: null, head_sha: fx.orphan });
    expect(rooted.body.files.map((f) => f.status)).toEqual(["added"]);
  });
});

describe("authorization", () => {
  it("answers a caller without access as if the repository did not exist", async () => {
    const stranger = await principalWithToken("user", "pat");
    for (const res of [
      await commitFiles("main", "", stranger.token),
      await compareFiles("main...feature", "", stranger.token),
      await compareFiles("malformed", "", stranger.token),
      await commitFiles("main", "?cursor=bad", stranger.token),
    ])
      expect(res).toMatchObject({ status: 404, body: { code: "repo_not_found" } });
  });

  it("needs contents:read", async () => {
    const token = await scopedToken(owner.principalId, ["issues:read"]);
    for (const res of [
      await commitFiles("main", "", token),
      await compareFiles("main...feature", "", token),
    ])
      expect(res).toMatchObject({ status: 403, body: { code: "missing_permission" } });
    const reader = await scopedToken(owner.principalId, ["contents:read"]);
    expect((await commitFiles("main", "", reader)).status).toBe(200);
    expect((await compareFiles("main...feature", "", reader)).status).toBe(200);
  });
});

describe("the MCP tools", () => {
  it("list_commit_files answers as the REST operation does", async () => {
    const tool = await callTool(owner.token, "list_commit_files", {
      owner: owner.handle,
      repo: repo.name,
      ref: "feature",
    });
    expect(tool.isError).toBe(false);
    expect(tool.structured).toEqual((await commitFiles("feature")).body);
  });

  it("list_compare_files answers as the REST operation does", async () => {
    const tool = await callTool(owner.token, "list_compare_files", {
      owner: owner.handle,
      repo: repo.name,
      basehead: "main...feature",
      per_page: 2,
    });
    expect(tool.isError).toBe(false);
    expect(tool.structured).toEqual((await compareFiles("main...feature", "?per_page=2")).body);
  });
});
