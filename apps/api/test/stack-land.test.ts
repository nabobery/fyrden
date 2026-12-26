import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { PullStatusReader } from "../src/do/repo/pull-status.js";
import { REBASE_POLICY } from "../src/do/repo/rebase-replay.js";
import { STACK_LAND_POLICY } from "../src/do/repo/stack-lands.js";
import { RepoPush } from "../src/git/push/repo-push.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { recordingMetrics } from "./helpers/fetch-repo.js";
import { scopedToken } from "./helpers/principals.js";
import { inRepo } from "./helpers/repo-git.js";

type Layer = { number: number; status: string; base_ref: string; head_sha: string };
type Stack = {
  kind: string;
  trunk: string | null;
  layers: Layer[];
  landable_up_to: number | null;
  blocking_layer: number | null;
  can_land_all: boolean;
  land: Land | null;
};
type Land = {
  land_id: string;
  state: string;
  trunk: string;
  layers: number[];
  above: number | null;
  merged: { number: number; merge_commit_sha: string | null }[];
  current: { number: number; step: string } | null;
  pause: {
    reason: string;
    number: number;
    resume_at: string;
    observed_head_sha: string | null;
  } | null;
  abort: { reason: string } | null;
  detail: { code: string; message: string } | null;
};
type Landed = {
  dry_run: boolean;
  preview: { step: string; number: number }[] | null;
  land: Land | null;
  code?: string;
};
type Pull = {
  state: string;
  merged: boolean;
  base: { ref: string };
  head: { ref: string; sha: string };
  merge_commit_sha: string | null;
};
type Commit = {
  sha: string;
  parents: { sha: string }[];
  commit: { message: string; author: { name: string; email: string } };
};

let owner: Who;
let repo: { id: string; name: string };
let path: string;

const stub = () => env.REPO.getByName(repo.id);
const commitOn = async (branch: string, changes: Record<string, unknown>[], message: string) => {
  const made = await json<{ commit: { sha: string } }>(
    api("POST", `${path}/file-commits`, owner.token, { branch, message, changes }),
  );
  expect(made.status).toBe(201);
  return made.body.commit.sha;
};
const branch = async (name: string, from: string) => {
  const made = await json(
    api("POST", `${path}/git/refs`, owner.token, { ref: `refs/heads/${name}`, sha: from }),
  );
  expect(made.status).toBe(201);
};
const open = async (head: string, base: string) => {
  const opened = await json<{ number: number }>(
    api("POST", `${path}/pulls`, owner.token, { title: `Layer ${head}`, head, base }),
  );
  expect(opened.status).toBe(201);
  return opened.body.number;
};
const pull = async (number: number) =>
  (await json<Pull>(api("GET", `${path}/pulls/${number}`, owner.token))).body;
const commitAt = async (ref: string) =>
  (await json<Commit>(api("GET", `${path}/commits/${ref}`, owner.token))).body;
const file = async (name: string, ref = "main") => {
  const got = await json<{ content?: string }>(
    api("GET", `${path}/contents/${name}?ref=${ref}`, owner.token),
  );
  return got.body.content === undefined ? undefined : atob(got.body.content.replace(/\n/g, ""));
};
const stack = async (number: number) =>
  json<Stack>(api("GET", `${path}/pulls/${number}/stack`, owner.token));
const land = (number: number, body: Record<string, unknown> = {}, who: Who = owner) =>
  json<Landed>(api("POST", `${path}/pulls/${number}/stack/land`, who.token, body));
const landOf = async (number: number) =>
  (await json<Land>(api("GET", `${path}/pulls/${number}/stack/land`, owner.token))).body;

/** Runs the repository's alarm, its jobs made due, until the land holding `number` stops. */
async function drive(number: number): Promise<Land> {
  for (let i = 0; i < 80; i++) {
    const now = await landOf(number);
    if (now.state !== "running") return now;
    await inRepo(stub(), async (r: RepoDO) => {
      r.git.context.storage.sql.exec(
        "UPDATE jobs SET next_run_at = ? WHERE state = 'queued'",
        r.git.context.now(),
      );
      await r.alarm();
    });
  }
  throw new Error("the land did not stop");
}

/** Lands are driven only by `drive`: a request plans and stores, nothing more. */
/** Runs `act` once, as pull request `number`'s status is first read; returns the undo. */
const duringRead = (number: number, act: () => Promise<unknown>) => {
  const { read } = PullStatusReader.prototype;
  let armed = true;
  PullStatusReader.prototype.read = async function (
    this: PullStatusReader,
    ...args: Parameters<typeof read>
  ) {
    if (armed && args[0] === number) {
      armed = false;
      await act();
    }
    return read.apply(this, args);
  };
  return () => {
    PullStatusReader.prototype.read = read;
  };
};
const pushedDuringRead = (number: number, branchName: string) =>
  duringRead(number, () =>
    commitOn(branchName, [{ path: "during.txt", content: "during\n" }], "Push during read"),
  );
const undriven = () =>
  inRepo(stub(), (r: RepoDO) => {
    r.stackLandPolicy = { ...STACK_LAND_POLICY, requestMs: 0 };
  });

let base: string;
beforeEach(async () => {
  // Every request here comes from one address: the file makes more than the per-address
  // authentication limit allows in a minute.
  vi.spyOn(env.RATE_LIMIT_AUTH, "limit").mockResolvedValue({ success: true });
  owner = await user();
  repo = (
    await json<{ id: string; name: string }>(
      api("POST", "/user/repos", owner.token, { name: uniqueId("r") }),
    )
  ).body;
  path = `/repos/${owner.handle}/${repo.name}`;
  base = await commitOn("main", [{ path: "base.txt", content: "base\n" }], "base");
});

/** Three layers: a on main, b on a, c on b, each adding its own file. */
async function threeLayers() {
  await branch("a", base);
  await commitOn("a", [{ path: "a.txt", content: "a\n" }], "Add a");
  const aTip = (await commitAt("a")).sha;
  await branch("b", aTip);
  await commitOn("b", [{ path: "b.txt", content: "b\n" }], "Add b");
  const bTip = (await commitAt("b")).sha;
  await branch("c", bTip);
  await commitOn("c", [{ path: "c.txt", content: "c\n" }], "Add c");
  return [await open("a", "main"), await open("b", "a"), await open("c", "b")] as const;
}

describe("stacks", () => {
  it("reads a stack bottom first, each layer's readiness, from any layer", async () => {
    const [one, two, three] = await threeLayers();
    await inRepo(stub(), async (r: RepoDO) => {
      r.git.context.storage.sql.exec(
        "UPDATE jobs SET next_run_at = ? WHERE state = 'queued'",
        r.git.context.now(),
      );
      await r.alarm();
    });
    const got = await stack(two);
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({
      kind: "stack",
      trunk: "main",
      landable_up_to: three,
      blocking_layer: null,
      can_land_all: true,
      land: null,
    });
    expect(got.body.layers.map((l) => [l.number, l.base_ref, l.status])).toEqual([
      [one, "main", "ready"],
      [two, "a", "ready"],
      [three, "b", "ready"],
    ]);
    await json(api("PATCH", `${path}/pulls/${one}`, owner.token, { draft: true }));
    const drafted = await stack(three);
    expect(drafted.body.layers.map((l) => l.status)).toEqual([
      "draft",
      "blocked_downstack",
      "blocked_downstack",
    ]);
    expect(drafted.body).toMatchObject({ blocking_layer: one, can_land_all: false });
  });

  it("answers a dry run's steps and changes nothing", async () => {
    const [one, two, three] = await threeLayers();
    const planned = await land(two, { dry_run: true, up_to_pull: two });
    expect(planned.status).toBe(200);
    expect(planned.body.land).toBeNull();
    expect(planned.body.preview).toEqual([
      { step: "verify_head", number: one },
      { step: "merge_layer", number: one },
      { step: "retarget_next", number: two },
      { step: "rebase_next", number: two },
      { step: "await_checks", number: two },
      { step: "verify_head", number: two },
      { step: "merge_layer", number: two },
      { step: "retarget_next", number: three },
      { step: "rebase_next", number: three },
    ]);
    expect((await json(api("GET", `${path}/pulls/${one}/stack/land`, owner.token))).status).toBe(
      404,
    );
    expect((await pull(one)).merged).toBe(false);
  });

  it("lands every layer bottom first, each above retargeted and rebased onto the trunk", async () => {
    const [one, two, three] = await threeLayers();
    await undriven();
    const started = await land(one, { merge_method: "squash" });
    expect(started.status).toBe(200);
    expect(started.body.land).toMatchObject({ state: "running", layers: [one, two, three] });
    const done = await drive(one);
    expect(done).toMatchObject({ state: "completed", pause: null, detail: null });
    expect(done.merged.map((m) => m.number)).toEqual([one, two, three]);
    for (const n of [one, two, three]) expect((await pull(n)).merged).toBe(true);
    expect((await pull(two)).base.ref).toBe("main");
    expect((await pull(three)).base.ref).toBe("main");
    for (const name of ["a.txt", "b.txt", "c.txt"]) expect(await file(name)).toBeDefined();
    const tip = await commitAt("main");
    expect(tip.sha).toBe(done.merged[2]?.merge_commit_sha);
    expect(tip.commit.message).toContain(`(#${three})`);
    const below = await commitAt(tip.parents[0]?.sha as string);
    expect(below.sha).toBe(done.merged[1]?.merge_commit_sha);
  });

  it("stops after up_to_pull, with the layer above rebased onto the trunk", async () => {
    const [one, two, three] = await threeLayers();
    await undriven();
    await land(one, { up_to_pull: one });
    expect(await drive(one)).toMatchObject({ state: "completed", above: two });
    expect((await pull(one)).merged).toBe(true);
    const above = await pull(two);
    expect(above).toMatchObject({ merged: false, base: { ref: "main" } });
    const rebased = await commitAt(above.head.sha);
    expect(rebased.commit.message).toBe("Add b");
    expect(rebased.parents[0]?.sha).toBe((await commitAt("main")).sha);
    expect(await file("b.txt", "b")).toBe("b\n");
    expect((await pull(three)).base.ref).toBe("b");
  });

  it("pauses before stop_on_layer once, and goes on when resumed", async () => {
    const [one, two, three] = await threeLayers();
    await undriven();
    await land(one, { stop_on_layer: two });
    const stopped = await drive(one);
    expect(stopped).toMatchObject({
      state: "paused",
      pause: { reason: "stop_on_layer", number: two, resume_at: "verify_head" },
      current: { number: two, step: "verify_head" },
    });
    expect((await pull(one)).merged).toBe(true);
    expect((await pull(two)).merged).toBe(false);
    const resumed = await land(three, { resume: true });
    expect(resumed.status).toBe(200);
    expect(await drive(one)).toMatchObject({ state: "completed" });
    expect((await pull(three)).merged).toBe(true);
  });

  it("still shows the land under way on a layer it has merged", async () => {
    const [one, two] = await threeLayers();
    await undriven();
    await land(one, { stop_on_layer: two });
    const stopped = await drive(one);
    expect(stopped).toMatchObject({ state: "paused", pause: { reason: "stop_on_layer" } });
    expect((await stack(one)).body).toMatchObject({
      kind: "not_open",
      land: { land_id: stopped.land_id, state: "paused" },
    });
  });

  it("reads each layer's head with the readiness judged for it", async () => {
    const [one, two] = await threeLayers();
    const judged = (await pull(one)).head.sha;
    await inRepo(stub(), (r: RepoDO) => {
      r.stackHooks.afterStatusRead = async (number) => {
        if (number !== one) return;
        r.stackHooks = {};
        await commitOn("a", [{ path: "later.txt", content: "later\n" }], "Push later");
      };
    });
    const got = await stack(two);
    expect((await pull(one)).head.sha).not.toBe(judged);
    expect(got.body.layers.find((l) => l.number === one)?.head_sha).toBe(judged);
  });

  it("pauses on a conflicting rebase with its paths as data, and aborts", async () => {
    await branch("a", base);
    await commitOn("a", [{ path: "a.txt", content: "a\n" }], "Add a");
    await branch("b", (await commitAt("a")).sha);
    await commitOn("b", [{ path: "base.txt", content: "from b\n" }], "Change base in b");
    const one = await open("a", "main");
    const two = await open("b", "a");
    await commitOn("main", [{ path: "base.txt", content: "from main\n" }], "Change base");
    await undriven();
    await land(one);
    const paused = await drive(one);
    expect(paused).toMatchObject({
      state: "paused",
      pause: { reason: "rebase_conflicted", number: two, resume_at: "rebase_next" },
      detail: { code: "merge_conflict" },
    });
    expect(paused.detail?.message).toContain("base.txt");
    expect((await pull(one)).merged).toBe(true);
    expect((await pull(two)).base.ref).toBe("main");
    const again = await land(two);
    expect(again).toMatchObject({ status: 409, body: { code: "land_in_progress" } });
    const aborted = await json<Land>(
      api("POST", `${path}/pulls/${two}/stack/land/abort`, owner.token, {}),
    );
    expect(aborted.body).toMatchObject({ state: "aborted", abort: { reason: "requested" } });
    expect(
      await inRepo(
        stub(),
        (r: RepoDO) =>
          r.git.context.storage.sql
            .exec<{ n: number }>("SELECT count(*) AS n FROM merge_saga_objects")
            .one().n,
      ),
    ).toBe(0);
  });

  it("pauses on a moved head, and goes on from it once accepted", async () => {
    const [one, two, three] = await threeLayers();
    await undriven();
    await land(one, { stop_on_layer: two });
    expect(await drive(one)).toMatchObject({ state: "paused" });
    const moved = await commitOn("b", [{ path: "b2.txt", content: "more\n" }], "More b");
    await land(one, { resume: true });
    const drifted = await drive(one);
    expect(drifted).toMatchObject({
      state: "paused",
      pause: { reason: "head_drift", number: two, observed_head_sha: moved },
    });
    expect((await pull(two)).merged).toBe(false);
    await land(one, { resume: true, accept_head_sha: moved });
    expect(await drive(one)).toMatchObject({ state: "completed" });
    expect(await file("b2.txt")).toBe("more\n");
    expect((await pull(three)).merged).toBe(true);
  });

  it("recovers a merge made but not recorded, from the layer found merged at its head", async () => {
    const [one, two] = await threeLayers();
    await undriven();
    await land(one, { up_to_pull: one });
    const merged = await json<{ sha: string }>(
      api("PUT", `${path}/pulls/${one}/merge`, owner.token, {}),
    );
    expect(merged.status).toBe(200);
    const done = await drive(one);
    expect(done).toMatchObject({ state: "completed", merged: [{ number: one }] });
    expect((await pull(two)).base.ref).toBe("main");
  });

  it("prepares a bottom layer still on a merged layer's branch, then lands it", async () => {
    const [one, two, three] = await threeLayers();
    const squashed = await json<{ sha: string }>(
      api("PUT", `${path}/pulls/${one}/merge`, owner.token, { merge_method: "squash" }),
    );
    expect(squashed.status).toBe(200);
    const got = await stack(two);
    expect(got.body).toMatchObject({ kind: "stack", trunk: "main" });
    expect(got.body.layers.map((l) => [l.number, l.status])).toEqual([
      [one, "already_merged"],
      [two, expect.any(String)],
      [three, expect.any(String)],
    ]);
    const planned = await land(two, { dry_run: true });
    expect(planned.body.preview?.slice(0, 4)).toEqual([
      { step: "retarget_next", number: two },
      { step: "rebase_next", number: two },
      { step: "await_checks", number: two },
      { step: "verify_head", number: two },
    ]);
    await undriven();
    const started = await land(two);
    expect(started.body.land).toMatchObject({
      state: "running",
      layers: [two, three],
      merged: [],
      current: { number: two },
    });
    const done = await drive(two);
    expect(done).toMatchObject({ state: "completed", detail: null });
    expect(done.merged.map((m) => m.number)).toEqual([two, three]);
    const rebased = await commitAt((await pull(two)).head.sha);
    expect(rebased.commit.message).toBe("Add b");
    expect(rebased.parents.map((p) => p.sha)).toEqual([squashed.body.sha]);
    for (const name of ["a.txt", "b.txt", "c.txt"]) expect(await file(name)).toBeDefined();
  });

  it("pauses a prepared layer's conflicting rebase, and lands the head it is given", async () => {
    await branch("a", base);
    await commitOn("a", [{ path: "a.txt", content: "a\n" }], "Add a");
    await branch("b", (await commitAt("a")).sha);
    await commitOn("b", [{ path: "base.txt", content: "from b\n" }], "Change base in b");
    const one = await open("a", "main");
    const two = await open("b", "a");
    await json(api("PUT", `${path}/pulls/${one}/merge`, owner.token, { merge_method: "squash" }));
    await commitOn("main", [{ path: "base.txt", content: "from main\n" }], "Change base");
    await undriven();
    await land(two);
    expect(await drive(two)).toMatchObject({
      state: "paused",
      pause: { reason: "rebase_conflicted", number: two, resume_at: "rebase_next" },
      current: { number: two, step: "rebase_next" },
      detail: { code: "merge_conflict" },
    });
    expect((await pull(two)).base.ref).toBe("main");
    await commitOn("main", [{ path: "base.txt", content: "base\n" }], "Revert base");
    const moved = await commitOn("b", [{ path: "b2.txt", content: "b2\n" }], "More b");
    await land(two, { resume: true });
    expect(await drive(two)).toMatchObject({
      state: "paused",
      pause: { reason: "head_drift", number: two, observed_head_sha: moved },
    });
    await land(two, { resume: true, accept_head_sha: moved });
    expect(await drive(two)).toMatchObject({ state: "completed", merged: [{ number: two }] });
    expect(await file("b2.txt")).toBe("b2\n");
    expect(await file("base.txt")).toBe("from b\n");
  });

  it("refuses a land without write access, and an unknown pull request", async () => {
    const [one] = await threeLayers();
    const stranger = await user();
    expect((await land(one, {}, stranger)).status).toBe(404);
    expect(await land(999)).toMatchObject({ status: 404, body: { code: "pull_not_found" } });
  });

  it("refuses a land to a token without pull_requests:write, and resume with dry_run", async () => {
    const [one] = await threeLayers();
    const token = await scopedToken(owner.principalId, [
      "metadata:read",
      "contents:write",
      "pull_requests:read",
    ]);
    expect(await land(one, {}, { ...owner, token })).toMatchObject({
      status: 403,
      body: { code: "missing_permission" },
    });
    expect(await land(one, { dry_run: true }, { ...owner, token })).toMatchObject({ status: 200 });
    expect(await land(one, { resume: true, dry_run: true })).toMatchObject({
      status: 422,
      body: { code: "invalid_input" },
    });
  });

  it("refuses a stack with a layer in a fork", async () => {
    const [one, two] = await threeLayers();
    await inRepo(stub(), (r: RepoDO) => {
      r.git.context.storage.sql.exec(
        "UPDATE pull_requests SET head_repo_id = 'rep_elsewhere' WHERE number = ?",
        two,
      );
    });
    expect(await land(one)).toMatchObject({ status: 422, body: { code: "fork_stack" } });
  });
});

describe("stacks found among many pull requests", () => {
  it("never walks through a closed pull request into other stacks", async () => {
    await branch("stable", base);
    await branch("release", base);
    await commitOn("release", [{ path: "r.txt", content: "r\n" }], "Add r");
    const old = await open("release", "main");
    await json(api("PATCH", `${path}/pulls/${old}`, owner.token, { state: "closed" }));
    await commitOn("main", [{ path: "m.txt", content: "m\n" }], "Add m");
    await open("main", "stable");
    for (const name of ["x", "y", "z"]) {
      await branch(name, (await commitAt("main")).sha);
      await commitOn(name, [{ path: `${name}.txt`, content: `${name}\n` }], `Add ${name}`);
      await open(name, "main");
    }
    await branch("topic", (await commitAt("release")).sha);
    await commitOn("topic", [{ path: "t.txt", content: "t\n" }], "Add t");
    const topic = await open("topic", "release");
    await inRepo(stub(), (r: RepoDO) => {
      r.stackLandPolicy = { ...STACK_LAND_POLICY, maxPulls: 3 };
    });
    expect((await stack(topic)).body).toMatchObject({ kind: "stack", trunk: "release" });
  });

  it("reports a layer whose parent was closed and its branch deleted as a broken link", async () => {
    await branch("a", base);
    await commitOn("a", [{ path: "a.txt", content: "a\n" }], "Add a");
    await branch("b", (await commitAt("a")).sha);
    await commitOn("b", [{ path: "b.txt", content: "b\n" }], "Add b");
    const one = await open("a", "main");
    const two = await open("b", "a");
    await json(api("PATCH", `${path}/pulls/${one}`, owner.token, { state: "closed" }));
    expect((await api("DELETE", `${path}/git/refs/heads/a`, owner.token)).status).toBe(204);
    const got = await stack(two);
    expect(got.body).toMatchObject({
      kind: "rejected",
      diagnostics: [{ kind: "broken_link", pulls: [two, one] }],
    });
  });

  it("counts no merged layer whose branch moved on since toward the bound", async () => {
    await branch("s", base);
    await commitOn("s", [{ path: "s.txt", content: "s\n" }], "Add s");
    const merged = await open("s", "main");
    const made = await api("PUT", `${path}/pulls/${merged}/merge`, owner.token, {
      merge_method: "merge",
    });
    expect(made.status).toBe(200);
    await commitOn("s", [{ path: "s2.txt", content: "s2\n" }], "Reuse s");
    await branch("topic", (await commitAt("s")).sha);
    await commitOn("topic", [{ path: "t.txt", content: "t\n" }], "Add t");
    const topic = await open("topic", "s");
    await inRepo(stub(), (r: RepoDO) => {
      r.stackLandPolicy = { ...STACK_LAND_POLICY, maxPulls: 1 };
    });
    expect((await stack(topic)).body).toMatchObject({ kind: "stack", trunk: "s" });
  });

  it("reads only the pull requests linked to the stack, and refuses one past the bound", async () => {
    for (const name of ["x", "y", "z"]) {
      await branch(name, base);
      await commitOn(name, [{ path: `${name}.txt`, content: `${name}\n` }], `Add ${name}`);
      await open(name, "main");
    }
    const [one, , three] = await threeLayers();
    await inRepo(stub(), (r: RepoDO) => {
      r.stackLandPolicy = { ...STACK_LAND_POLICY, maxPulls: 3 };
    });
    const got = await stack(three);
    expect(got.body.layers.map((l) => l.number)).toEqual([one, one + 1, three]);
    await inRepo(stub(), (r: RepoDO) => {
      r.stackLandPolicy = { ...STACK_LAND_POLICY, maxPulls: 2 };
    });
    expect((await stack(three)).body.kind).toBe("too_large");
    expect(await land(one)).toMatchObject({ status: 422, body: { code: "too_large" } });
  });
});

/** The push a land's head rebase stored, as the repository's push code sees its storage. */
const rebaseUpload = (push: RepoPush): string | undefined => {
  const { git } = push as unknown as { git: RepoDO["git"] };
  const [row] = git.context.storage.sql
    .exec<{ rebase_json: string | null }>("SELECT rebase_json FROM stack_lands")
    .toArray();
  return row?.rebase_json
    ? (JSON.parse(row.rebase_json) as { upload?: { uploadId: string } }).upload?.uploadId
    : undefined;
};

describe("stack lands meeting other writes", () => {
  const actor = () => ({ principal: owner.principalId, via: "api" as const });

  it("aborted while a layer's merge is under way: the merge is refused, nothing lands", async () => {
    const [one] = await threeLayers();
    await undriven();
    await land(one);
    const before = (await commitAt("main")).sha;
    await inRepo(stub(), (r: RepoDO) => {
      r.mergeHooks = {
        beforeFinish: async () => {
          r.mergeHooks = {};
          expect((await r.abortStackLand(one, actor())).ok).toBe(true);
        },
      };
    });
    expect(await drive(one)).toMatchObject({ state: "aborted" });
    expect((await pull(one)).merged).toBe(false);
    expect((await commitAt("main")).sha).toBe(before);
  });

  it("fails a land only for errors in a row, not ones its rebase's progress separates", async () => {
    const [one] = await threeLayers();
    await undriven();
    await inRepo(stub(), (r: RepoDO) => {
      r.stackLandPolicy = { ...r.stackLandPolicy, maxFailures: 2 };
      const thrown = new Set<string>();
      r.stackHooks.beforeStep = async () => {
        const row = r.git.context.storage.sql
          .exec<{ rebase_json: string | null }>(
            "SELECT rebase_json FROM stack_lands WHERE state = 'running'",
          )
          .toArray()[0];
        if (!row?.rebase_json) return;
        const at = (JSON.parse(row.rebase_json) as { upload?: unknown }).upload
          ? "stored"
          : "planned";
        if (thrown.has(at)) return;
        thrown.add(at);
        throw new Error(`a passing failure while ${at}`);
      };
    });
    try {
      await land(one, { up_to_pull: one });
      expect(await drive(one)).toMatchObject({ state: "completed" });
    } finally {
      await inRepo(stub(), (r: RepoDO) => {
        r.stackHooks = {};
      });
    }
  });

  it("refuses an abort while the rebase merge it started runs on, even paused", async () => {
    const [one] = await threeLayers();
    await commitOn("main", [{ path: "m.txt", content: "m\n" }], "Move main");
    await undriven();
    await inRepo(stub(), (r: RepoDO) => {
      r.rebasePolicy = { ...REBASE_POLICY, requestCalls: 0 };
    });
    expect((await land(one, { merge_method: "rebase" })).status).toBe(200);
    const sliceOfLand = () =>
      inRepo(stub(), async (r: RepoDO) => {
        const sql = r.git.context.storage.sql;
        const now = r.git.context.now();
        sql.exec(
          "UPDATE jobs SET next_run_at = CASE WHEN job_id LIKE 'merge-saga:%' THEN ? ELSE ? END WHERE state = 'queued'",
          now + 86_400_000,
          now,
        );
        await r.alarm();
        return sql
          .exec<{ state: string }>("SELECT state FROM merge_sagas WHERE pr_number = ?", one)
          .toArray()[0]?.state;
      });
    let saga: string | undefined;
    for (let i = 0; i < 5 && saga !== "running"; i++) saga = await sliceOfLand();
    expect(saga).toBe("running");
    const drafted = await json(api("PATCH", `${path}/pulls/${one}`, owner.token, { draft: true }));
    expect(drafted.status).toBe(200);
    await sliceOfLand();
    expect(await landOf(one)).toMatchObject({ state: "paused", pause: { number: one } });
    const aborted = await json<{ code: string }>(
      api("POST", `${path}/pulls/${one}/stack/land/abort`, owner.token, {}),
    );
    expect(aborted.status).toBe(409);
    expect(aborted.body.code).toBe("merge_in_progress");
    // A rebase whose job is gone commits nothing more: it no longer holds the abort.
    await inRepo(stub(), (r: RepoDO) => {
      r.git.context.storage.sql.exec("DELETE FROM jobs WHERE job_id = ?", `merge-saga:${one}`);
    });
    const again = await json(api("POST", `${path}/pulls/${one}/stack/land/abort`, owner.token, {}));
    expect(again.status).toBe(200);
  });

  it("publishes a rebase indexed over many slices from the one upload it stored", async () => {
    const [one, two] = await threeLayers();
    await undriven();
    await land(one, { up_to_pull: one });
    const { status } = RepoPush.prototype;
    const uploads = new Set<string>();
    let indexing = 8;
    RepoPush.prototype.status = async function (
      this: RepoPush,
      ...args: Parameters<typeof status>
    ) {
      const [uploadId] = args;
      if (rebaseUpload(this) === uploadId) {
        uploads.add(uploadId);
        if (indexing > 0) {
          indexing--;
          return { state: "indexing", sideband: false };
        }
      }
      return status.apply(this, args);
    };
    try {
      expect(await drive(one)).toMatchObject({ state: "completed", above: two });
    } finally {
      RepoPush.prototype.status = status;
    }
    expect({ uploads: uploads.size, indexing }).toEqual({ uploads: 1, indexing: 0 });
    const rebased = await commitAt((await pull(two)).head.sha);
    expect(rebased.parents[0]?.sha).toBe((await commitAt("main")).sha);
  });

  it("makes a rebase's push again when its stored upload was cancelled before it committed", async () => {
    const [one, two] = await threeLayers();
    await undriven();
    await land(one, { up_to_pull: one });
    const { status } = RepoPush.prototype;
    const uploads = new Set<string>();
    RepoPush.prototype.status = async function (
      this: RepoPush,
      ...args: Parameters<typeof status>
    ) {
      const [uploadId] = args;
      if (rebaseUpload(this) === uploadId && !uploads.has(uploadId)) {
        uploads.add(uploadId);
        if (uploads.size === 1) await this.abort(uploadId);
      }
      return status.apply(this, args);
    };
    try {
      expect(await drive(one)).toMatchObject({ state: "completed", above: two });
    } finally {
      RepoPush.prototype.status = status;
    }
    expect(uploads.size).toBe(2);
  });

  it("rebases a layer reopened while its rebase was stored again, not from the stored push", async () => {
    const [one, two] = await threeLayers();
    await undriven();
    await land(one, { up_to_pull: one });
    const { status } = RepoPush.prototype;
    const uploads = new Set<string>();
    RepoPush.prototype.status = async function (
      this: RepoPush,
      ...args: Parameters<typeof status>
    ) {
      const [uploadId] = args;
      if (rebaseUpload(this) === uploadId && !uploads.has(uploadId)) {
        uploads.add(uploadId);
        if (uploads.size === 1) {
          for (const state of ["closed", "open"]) {
            const changed = await api("PATCH", `${path}/pulls/${two}`, owner.token, { state });
            expect(changed.status).toBe(200);
          }
          return { state: "indexing", sideband: false };
        }
      }
      return status.apply(this, args);
    };
    try {
      expect(await drive(one)).toMatchObject({ state: "completed", above: two });
    } finally {
      RepoPush.prototype.status = status;
    }
    expect(uploads.size).toBe(2);
  });

  it("leaves a rebase's upload to the run that took the land over while it was committed", async () => {
    const [one] = await threeLayers();
    await undriven();
    await land(one, { up_to_pull: one });
    const { finalize } = RepoPush.prototype;
    let left: string | undefined;
    RepoPush.prototype.finalize = async function (
      this: RepoPush,
      ...args: Parameters<typeof finalize>
    ) {
      const [uploadId] = args;
      if (left !== undefined || rebaseUpload(this) !== uploadId) return finalize.apply(this, args);
      const sql = (this as unknown as { git: RepoDO["git"] }).git.context.storage.sql;
      sql.exec("UPDATE jobs SET claim = claim + 1 WHERE job_id LIKE 'stack-land:%'");
      const response = await finalize.apply(this, args);
      left = (await this.status(uploadId, 0)).state;
      return response;
    };
    try {
      for (let i = 0; i < 80 && left === undefined; i++)
        await inRepo(stub(), async (r: RepoDO) => {
          r.git.context.storage.sql.exec(
            "UPDATE jobs SET next_run_at = ? WHERE state = 'queued'",
            r.git.context.now(),
          );
          await r.alarm();
        });
    } finally {
      RepoPush.prototype.finalize = finalize;
    }
    expect(left).toBe("ready");
  });

  it("rebases a layer reopened as its rebase was committed again, not pausing", async () => {
    const [one, two] = await threeLayers();
    await undriven();
    await land(one, { up_to_pull: one });
    const { finalize } = RepoPush.prototype;
    const uploads = new Set<string>();
    RepoPush.prototype.finalize = async function (
      this: RepoPush,
      ...args: Parameters<typeof finalize>
    ) {
      const [uploadId] = args;
      if (rebaseUpload(this) === uploadId && !uploads.has(uploadId)) {
        uploads.add(uploadId);
        if (uploads.size === 1)
          for (const state of ["closed", "open"]) {
            const changed = await api("PATCH", `${path}/pulls/${two}`, owner.token, { state });
            expect(changed.status).toBe(200);
          }
      }
      return finalize.apply(this, args);
    };
    try {
      expect(await drive(one)).toMatchObject({ state: "completed", above: two });
    } finally {
      RepoPush.prototype.finalize = finalize;
    }
    expect(uploads.size).toBe(2);
  });

  it("discards a stored upload when the land is aborted before it is published", async () => {
    const [one] = await threeLayers();
    await undriven();
    await land(one, { up_to_pull: one });
    const { status } = RepoPush.prototype;
    RepoPush.prototype.status = async function (
      this: RepoPush,
      ...args: Parameters<typeof status>
    ) {
      if (rebaseUpload(this) === args[0]) return { state: "indexing", sideband: false };
      return status.apply(this, args);
    };
    let held = false;
    try {
      for (let i = 0; i < 12 && !held; i++) {
        held = await inRepo(stub(), async (r: RepoDO) => {
          const [row] = r.git.context.storage.sql
            .exec<{ rebase_json: string | null }>("SELECT rebase_json FROM stack_lands")
            .toArray();
          if (row?.rebase_json && JSON.parse(row.rebase_json).upload) return true;
          r.git.context.storage.sql.exec(
            "UPDATE jobs SET next_run_at = ? WHERE state = 'queued'",
            r.git.context.now(),
          );
          await r.alarm();
          return false;
        });
      }
      expect(held).toBe(true);
      const aborted = await json<Land>(
        api("POST", `${path}/pulls/${one}/stack/land/abort`, owner.token, {}),
      );
      expect(aborted.body).toMatchObject({ state: "aborted" });
    } finally {
      RepoPush.prototype.status = status;
    }
    const left = await inRepo(stub(), (r: RepoDO) => ({
      objects: r.git.context.storage.sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM merge_saga_objects")
        .one().n,
      open: r.git.context.storage.sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM uploads WHERE state NOT IN ('committed', 'rejected', 'expired')",
        )
        .one().n,
    }));
    expect(left).toEqual({ objects: 0, open: 0 });
  });

  it("leaves a layer someone else retargeted meanwhile, and pauses", async () => {
    const [one, two] = await threeLayers();
    await branch("release", base);
    await undriven();
    await land(one, { up_to_pull: one });
    await inRepo(stub(), (r: RepoDO) => {
      r.changeHooks.beforeChange = async (method) => {
        if (method !== "stackRetarget") return;
        r.changeHooks = {};
        r.git.context.storage.sql.exec(
          "UPDATE pull_requests SET base_ref = 'release' WHERE number = ?",
          two,
        );
      };
    });
    expect(await drive(one)).toMatchObject({
      state: "paused",
      pause: { reason: "retarget_refused", number: two, resume_at: "retarget_next" },
    });
    expect((await pull(one)).merged).toBe(true);
    expect((await pull(two)).base.ref).toBe("release");
  });

  it("lands only the layers it admitted, leaving one opened above meanwhile on its parent", async () => {
    const [one, two, three] = await threeLayers();
    await json(api("PUT", `${path}/pulls/${one}/merge`, owner.token, { merge_method: "squash" }));
    await undriven();
    await land(two);
    await branch("d", (await commitAt("c")).sha);
    await commitOn("d", [{ path: "d.txt", content: "d\n" }], "Add d");
    const four = await open("d", "c");
    expect(await drive(two)).toMatchObject({ state: "completed", layers: [two, three] });
    expect((await pull(three)).merged).toBe(true);
    expect(await pull(four)).toMatchObject({ merged: false, base: { ref: "c" } });
  });
});

describe("stack lands under approval rules", () => {
  let carol: Who;
  beforeEach(async () => {
    carol = await user();
    const added = await api("PUT", `${path}/collaborators/${carol.handle}`, owner.token, {
      permission: "push",
    });
    expect(added.status).toBeLessThan(300);
  });

  const ruleset = async (parameters: Record<string, unknown>) => {
    const made = await api("POST", `${path}/rulesets`, owner.token, {
      name: uniqueId("reviews"),
      enforcement: "active",
      conditions: { ref_name: { include: ["~DEFAULT_BRANCH"] } },
      rules: [
        {
          type: "pull_request",
          parameters: {
            required_approving_review_count: 1,
            dismiss_stale_reviews_on_push: false,
            require_last_push_approval: false,
            ...parameters,
          },
        },
      ],
    });
    expect(made.status).toBe(201);
  };
  const approve = async (...numbers: number[]) => {
    for (const n of numbers) {
      const approved = await api("POST", `${path}/pulls/${n}/reviews`, carol.token, {
        commit_id: (await pull(n)).head.sha,
        event: "APPROVE",
      });
      expect(approved.status).toBeLessThan(300);
    }
  };
  const approvals = async (n: number) =>
    (
      await json<{ reviews: { approvals: number; satisfied: boolean | null } }>(
        api("GET", `${path}/pulls/${n}/status`, owner.token),
      )
    ).body.reviews;

  it("lands a three-layer stack unattended when approvals of earlier heads still count", async () => {
    await ruleset({});
    const layers = await threeLayers();
    await approve(...layers);
    const dry = await land(layers[0], { dry_run: true });
    expect(dry.body).toMatchObject({ reapproval: [] });
    await undriven();
    await land(layers[0]);
    expect(await drive(layers[0])).toMatchObject({ state: "completed", pause: null });
    for (const n of layers) expect((await pull(n)).merged).toBe(true);
  });

  for (const rule of ["dismiss_stale_reviews_on_push", "require_last_push_approval"] as const)
    it(`pauses each rebased layer for approval again under ${rule}, and lands once approved`, async () => {
      await ruleset({ [rule]: true });
      const [one, two, three] = await threeLayers();
      await approve(one, two, three);
      const dry = await land(one, { dry_run: true });
      expect(dry.body).toMatchObject({ reapproval: [two, three] });
      await undriven();
      await land(one);
      for (const n of [two, three]) {
        expect(await drive(one)).toMatchObject({
          state: "paused",
          pause: { reason: "layer_not_ready", number: n, layer_status: "waiting" },
          detail: { code: "approval_required" },
        });
        expect((await pull(n)).base.ref).toBe("main");
        expect((await pull(n)).merged).toBe(false);
        await approve(n);
        await land(one, { resume: true });
      }
      expect(await drive(one)).toMatchObject({ state: "completed" });
      for (const n of [one, two, three]) expect((await pull(n)).merged).toBe(true);
    });

  it("foresees and pauses for the code owners' approvals a rebase dismisses", async () => {
    await commitOn(
      "main",
      [{ path: ".github/CODEOWNERS", content: `* @${carol.handle}\n` }],
      "Own",
    );
    await ruleset({
      required_approving_review_count: 0,
      dismiss_stale_reviews_on_push: true,
      require_code_owner_review: true,
    });
    const [one, two, three] = await threeLayers();
    await approve(one, two, three);
    expect((await land(one, { dry_run: true })).body).toMatchObject({ reapproval: [two, three] });
    await ruleset({ dismiss_stale_reviews_on_push: true, require_code_owner_review: true });
    await undriven();
    await land(one);
    expect(await drive(one)).toMatchObject({
      state: "paused",
      pause: { reason: "layer_not_ready", number: two },
      detail: { code: "approval_required" },
    });
  });

  it("drops the approvals of a layer pushed to before the land retargets it", async () => {
    await ruleset({});
    const [one, two] = await threeLayers();
    await approve(one, two);
    await undriven();
    await inRepo(stub(), (r: RepoDO) => {
      r.mergeHooks = {
        beforeFinish: async () => {
          r.mergeHooks = {};
          await commitOn("b", [{ path: "b2.txt", content: "b2\n" }], "Push to b");
        },
      };
    });
    await land(one);
    expect(await drive(one)).toMatchObject({
      state: "paused",
      pause: { reason: "head_drift", number: two },
    });
    expect((await pull(two)).base.ref).toBe("main");
    expect(await approvals(two)).toMatchObject({ approvals: 0, satisfied: false });
  });

  it("drops the approvals of a layer pushed away and back before the land retargets it", async () => {
    await ruleset({});
    await branch("a", base);
    await commitOn("a", [{ path: "a.txt", content: "a\n" }], "Add a");
    await branch("b", (await commitAt("a")).sha);
    await commitOn("b", [{ path: "b.txt", content: "b\n" }], "Add b");
    const one = await open("a", "main");
    const two = await open("b", "a");
    await approve(one);
    const planned = (await pull(two)).head.sha;
    await undriven();
    await inRepo(stub(), (r: RepoDO) => {
      r.mergeHooks = {
        beforeFinish: async () => {
          r.mergeHooks = {};
          await commitOn("b", [{ path: "away.txt", content: "away\n" }], "Push away");
          await approve(two);
          const gone = await api("DELETE", `${path}/git/refs/heads/b`, owner.token);
          expect(gone.status).toBe(204);
          await branch("b", planned);
        },
      };
    });
    await land(one);
    expect((await pull(two)).head.sha).toBe(planned);
    expect(await drive(one)).toMatchObject({
      state: "paused",
      pause: { reason: "layer_not_ready", number: two },
      detail: { code: "approval_required" },
    });
    expect((await pull(two)).base.ref).toBe("main");
  });

  it("drops the approvals of a layer pushed away and back while the land is planned", async () => {
    await ruleset({});
    await branch("a", base);
    await commitOn("a", [{ path: "a.txt", content: "a\n" }], "Add a");
    await branch("b", (await commitAt("a")).sha);
    await commitOn("b", [{ path: "b.txt", content: "b\n" }], "Add b");
    const one = await open("a", "main");
    const two = await open("b", "a");
    await approve(one);
    const planned = (await pull(two)).head.sha;
    await undriven();
    await inRepo(stub(), (r: RepoDO) => {
      r.stackHooks.afterStatusRead = async (number) => {
        if (number !== two) return;
        r.stackHooks = {};
        await commitOn("b", [{ path: "away.txt", content: "away\n" }], "Push away");
        await approve(two);
        const gone = await api("DELETE", `${path}/git/refs/heads/b`, owner.token);
        expect(gone.status).toBe(204);
        await branch("b", planned);
      };
    });
    await land(one);
    expect((await pull(two)).head.sha).toBe(planned);
    expect(await drive(one)).toMatchObject({
      state: "paused",
      pause: { reason: "layer_not_ready", number: two },
      detail: { code: "approval_required" },
    });
  });

  const twoApproved = async () => {
    await ruleset({ dismiss_stale_reviews_on_push: true });
    await branch("a", base);
    await commitOn("a", [{ path: "a.txt", content: "a\n" }], "Add a");
    await branch("b", (await commitAt("a")).sha);
    await commitOn("b", [{ path: "b.txt", content: "b\n" }], "Add b");
    const one = await open("a", "main");
    const two = await open("b", "a");
    await approve(one, two);
    await undriven();
    return [one, two] as const;
  };

  it("pauses as moved on a layer pushed while the land verifies it", async () => {
    const [one] = await twoApproved();
    await land(one);
    const restore = pushedDuringRead(one, "a");
    try {
      expect(await drive(one)).toMatchObject({
        state: "paused",
        pause: { reason: "head_drift", number: one },
      });
    } finally {
      restore();
    }
  });

  it("plans the head a layer was pushed to while the land read it", async () => {
    const [one] = await twoApproved();
    const restore = pushedDuringRead(one, "a");
    try {
      expect((await land(one)).status).toBe(200);
    } finally {
      restore();
    }
    expect(await drive(one)).toMatchObject({
      state: "paused",
      pause: { reason: "layer_not_ready", number: one },
      detail: { code: "approval_required" },
    });
  });

  it("still drops the approvals of a layer someone retargets by hand", async () => {
    await ruleset({});
    const [, two] = await threeLayers();
    await approve(two);
    expect(await approvals(two)).toMatchObject({ approvals: 1 });
    const moved = await api("PATCH", `${path}/pulls/${two}`, owner.token, { base: "main" });
    expect(moved.status).toBe(200);
    expect(await approvals(two)).toMatchObject({ approvals: 0, satisfied: false });
  });
});

describe("stack lands' reads", () => {
  it("summarizes a stack and its land from the repository's own records alone", async () => {
    const [one, two, three] = await threeLayers();
    const metrics = recordingMetrics();
    await inRepo(stub(), (r: RepoDO) => {
      r.metricsDataset = metrics.dataset;
    });
    type Summary = {
      kind: string;
      trunk: string | null;
      layers: { number: number; title: string; state: string; draft: boolean }[];
      land: {
        land_id: string;
        state: string;
        current: { number: number; step: string } | null;
        merged: number[];
        pause_reason: string | null;
      } | null;
    };
    const summary = async (n: number) =>
      json<Summary>(api("GET", `${path}/pulls/${n}/stack/summary`, owner.token));
    const read = await summary(two);
    expect(read.status).toBe(200);
    expect(read.body).toEqual({
      kind: "stack",
      trunk: "main",
      layers: [
        { number: one, title: "Layer a", state: "open", draft: false },
        { number: two, title: "Layer b", state: "open", draft: false },
        { number: three, title: "Layer c", state: "open", draft: false },
      ],
      land: null,
    });
    expect(metrics.points.filter((p) => p.name === "d1.query")).toEqual([]);
    await undriven();
    await land(one, { stop_on_layer: two });
    await drive(one);
    expect((await summary(three)).body.land).toEqual({
      land_id: expect.any(String),
      state: "paused",
      current: { number: two, step: "verify_head" },
      merged: [one],
      pause_reason: "stop_on_layer",
    });
    await branch("lone", base);
    await commitOn("lone", [{ path: "l.txt", content: "l\n" }], "Add l");
    const lone = await open("lone", "main");
    expect((await summary(lone)).body).toMatchObject({ kind: "stack", layers: [{ number: lone }] });
    expect((await summary(999)).status).toBe(404);
  });

  it("squashes each layer as its author, resumed by another with the default method", async () => {
    const carol = await user();
    await api("PUT", `${path}/collaborators/${carol.handle}`, owner.token, { permission: "push" });
    await branch("a", base);
    await commitOn("a", [{ path: "a.txt", content: "a\n" }], "Add a");
    await branch("b", (await commitAt("a")).sha);
    await commitOn("b", [{ path: "b.txt", content: "b\n" }], "Add b");
    const one = await open("a", "main");
    const opened = await json<{ number: number }>(
      api("POST", `${path}/pulls`, carol.token, { title: "Layer b", head: "b", base: "a" }),
    );
    const two = opened.body.number;
    await undriven();
    await land(one, { merge_method: "squash", stop_on_layer: two });
    expect(await drive(one)).toMatchObject({ state: "paused" });
    await land(one, { resume: true });
    expect(await drive(one)).toMatchObject({ state: "completed" });
    const squashed = await commitAt("main");
    expect(squashed.commit.message).toContain(`(#${two})`);
    expect(squashed.commit.author.name).toBe(carol.handle);
  });

  it("reads every layer's reviewers' activity in one query", async () => {
    const carol = await user();
    await api("PUT", `${path}/collaborators/${carol.handle}`, owner.token, { permission: "push" });
    const layers = await threeLayers();
    for (const n of layers)
      await api("POST", `${path}/pulls/${n}/reviews`, carol.token, {
        commit_id: (await pull(n)).head.sha,
        event: "APPROVE",
      });
    const metrics = recordingMetrics();
    await inRepo(stub(), (r: RepoDO) => {
      r.metricsDataset = metrics.dataset;
    });
    expect((await stack(layers[1])).body.kind).toBe("stack");
    const queries = metrics.points.filter(
      (p) => p.name === "d1.query" && p.blobs.includes("active_owners"),
    );
    expect(queries.reduce((n, p) => n + p.value, 0)).toBe(1);
  });
});

describe("stack lands woken by what they wait for", () => {
  /** Runs the repository's alarm as it would fire, only the jobs due now running, `times` times. */
  const alarms = async (times: number) => {
    for (let i = 0; i < times; i++) await inRepo(stub(), (r: RepoDO) => r.alarm());
  };
  const status = async (sha: string) => {
    const posted = await api("POST", `${path}/statuses/${sha}`, owner.token, {
      state: "success",
      context: "ci",
    });
    expect(posted.status).toBe(201);
  };

  /** Two layers under a required check, the land waiting on the rebased upper layer's. */
  const waitingOnChecks = async () => {
    const made = await api("POST", `${path}/rulesets`, owner.token, {
      name: uniqueId("checks"),
      enforcement: "active",
      conditions: { ref_name: { include: ["~DEFAULT_BRANCH"] } },
      rules: [
        {
          type: "required_status_checks",
          parameters: {
            required_status_checks: [{ context: "ci" }],
            strict_required_status_checks_policy: false,
          },
        },
      ],
    });
    expect(made.status).toBe(201);
    await branch("a", base);
    await commitOn("a", [{ path: "a.txt", content: "a\n" }], "Add a");
    await branch("b", (await commitAt("a")).sha);
    await commitOn("b", [{ path: "b.txt", content: "b\n" }], "Add b");
    const one = await open("a", "main");
    const two = await open("b", "a");
    await status((await pull(one)).head.sha);
    await inRepo(stub(), (r: RepoDO) => {
      r.stackLandPolicy = { ...STACK_LAND_POLICY, requestMs: 0, pollMs: 60 * 60_000 };
    });
    await land(one);
    await alarms(12);
    expect(await landOf(one)).toMatchObject({
      state: "running",
      current: { number: two, step: "await_checks" },
    });
    return [one, two] as const;
  };

  it("goes on once the rebased layer's required check passes, not at its next poll", async () => {
    const [one, two] = await waitingOnChecks();
    await status((await pull(two)).head.sha);
    await alarms(12);
    expect(await landOf(one)).toMatchObject({ state: "completed" });
    expect((await pull(two)).merged).toBe(true);
  });

  it("ends when the layer whose checks it waits on is closed, not when the wait runs out", async () => {
    const [one, two] = await waitingOnChecks();
    await commitOn("b", [{ path: "b2.txt", content: "b2\n" }], "Push to b before closing");
    const closed = await api("PATCH", `${path}/pulls/${two}`, owner.token, { state: "closed" });
    expect(closed.status).toBe(200);
    expect(await drive(one)).toMatchObject({
      state: "aborted",
      abort: { reason: "layer_closed" },
    });
  });

  it("refuses an abort while a rebase merge runs of the layer whose checks it awaits", async () => {
    const [one, two] = await waitingOnChecks();
    await inRepo(stub(), (r: RepoDO) => {
      const { view, undriven } = r.rebases;
      r.rebases.view = (n) =>
        n === two
          ? ({ ...view.call(r.rebases, n), state: "running" } as ReturnType<typeof view>)
          : view.call(r.rebases, n);
      r.rebases.undriven = (n) => (n === two ? false : undriven.call(r.rebases, n));
    });
    try {
      const aborted = await json<{ code: string }>(
        api("POST", `${path}/pulls/${one}/stack/land/abort`, owner.token, {}),
      );
      expect(aborted.status).toBe(409);
      expect(aborted.body.code).toBe("merge_in_progress");
    } finally {
      await inRepo(stub(), (r: RepoDO) => {
        Reflect.deleteProperty(r.rebases, "view");
        Reflect.deleteProperty(r.rebases, "undriven");
      });
    }
  });
});

describe("stack lands started from what was previewed", () => {
  type Previewed = Landed & {
    plan_digest: string | null;
    plan: {
      trunk: string;
      layers: { number: number; head_sha: string }[];
      above: { number: number; head_sha: string } | null;
      allowed_methods: string[];
    } | null;
  };
  const preview = async (number: number, body: Record<string, unknown> = {}) => {
    const got = await json<Previewed>(
      api("POST", `${path}/pulls/${number}/stack/land`, owner.token, { ...body, dry_run: true }),
    );
    expect(got.status).toBe(200);
    return got.body;
  };
  const noLand = async (number: number) =>
    expect((await api("GET", `${path}/pulls/${number}/stack/land`, owner.token)).status).toBe(404);

  it("answers the plan and its digest, and lands it when nothing moved", async () => {
    const [one, two, three] = await threeLayers();
    const previewed = await preview(two, { up_to_pull: two });
    expect(previewed.plan_digest).toMatch(/^v1:[0-9a-f]{64}$/);
    expect(previewed.plan).toEqual({
      trunk: "main",
      layers: [
        { number: one, head_sha: (await pull(one)).head.sha },
        { number: two, head_sha: (await pull(two)).head.sha },
      ],
      above: { number: three, head_sha: (await pull(three)).head.sha },
      allowed_methods: ["merge", "squash", "rebase"],
    });
    expect((await preview(one, { up_to_pull: two })).plan_digest).toBe(previewed.plan_digest);
    await undriven();
    const started = await json<Previewed>(
      api("POST", `${path}/pulls/${two}/stack/land`, owner.token, {
        up_to_pull: two,
        expected_plan_digest: previewed.plan_digest,
      }),
    );
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({
      plan_digest: previewed.plan_digest,
      land: { state: "running", layers: [one, two], above: three, revision: 0 },
    });
  });

  it("refuses a start once a layer the land acts on was pushed, and stores nothing", async () => {
    const [one, two] = await threeLayers();
    const { plan_digest } = await preview(one);
    await commitOn("c", [{ path: "late.txt", content: "late\n" }], "Push to the top");
    const refused = await land(one, { expected_plan_digest: plan_digest });
    expect(refused).toMatchObject({ status: 409, body: { code: "plan_changed" } });
    await noLand(one);
    const fresh = await preview(two);
    expect(fresh.plan_digest).not.toBe(plan_digest);
    await undriven();
    expect((await land(one, { expected_plan_digest: fresh.plan_digest })).status).toBe(200);
  });

  it("refuses a start with options other than those previewed", async () => {
    const [one] = await threeLayers();
    const { plan_digest } = await preview(one);
    const refused = await land(one, { merge_method: "squash", expected_plan_digest: plan_digest });
    expect(refused).toMatchObject({ status: 409, body: { code: "plan_changed" } });
    await noLand(one);
  });

  it("refuses a start after a layer is retargeted or one is opened above", async () => {
    const [one, two, three] = await threeLayers();
    const first = await preview(one);
    await branch("d", (await commitAt("c")).sha);
    await commitOn("d", [{ path: "d.txt", content: "d\n" }], "Add d");
    await open("d", "c");
    expect(await land(one, { expected_plan_digest: first.plan_digest })).toMatchObject({
      status: 409,
      body: { code: "plan_changed" },
    });
    const second = await preview(one);
    const moved = await api("PATCH", `${path}/pulls/${three}`, owner.token, { base: "main" });
    expect(moved.status).toBe(200);
    expect(await land(two, { expected_plan_digest: second.plan_digest })).toMatchObject({
      status: 409,
      body: { code: "plan_changed" },
    });
    await noLand(one);
  });

  it("lands what was previewed though the trunk moved, which the land verifies as it goes", async () => {
    const [one] = await threeLayers();
    const { plan_digest } = await preview(one);
    await commitOn("main", [{ path: "other.txt", content: "other\n" }], "Unrelated");
    await undriven();
    expect((await land(one, { expected_plan_digest: plan_digest })).status).toBe(200);
  });

  it("refuses a start when a layer is pushed while the start reads it", async () => {
    const [one] = await threeLayers();
    const { plan_digest } = await preview(one);
    const restore = pushedDuringRead(one, "a");
    try {
      expect(await land(one, { expected_plan_digest: plan_digest })).toMatchObject({
        status: 409,
        body: { code: "plan_changed" },
      });
    } finally {
      restore();
    }
    await noLand(one);
  });

  it("refuses a start when a layer is pushed after the start read it, before it is stored", async () => {
    const [one, two, three] = await threeLayers();
    const { plan_digest } = await preview(one);
    await inRepo(stub(), (r: RepoDO) => {
      r.stackHooks.afterStatusRead = async (number) => {
        if (number !== three) return;
        r.stackHooks = {};
        await commitOn("b", [{ path: "after.txt", content: "after\n" }], "Push after the read");
      };
    });
    expect(await land(two, { expected_plan_digest: plan_digest })).toMatchObject({
      status: 409,
      body: { code: "plan_changed" },
    });
    await noLand(one);
  });

  it("refuses a start as a changed plan once the layer asked for is closed", async () => {
    const [one, two] = await threeLayers();
    const { plan_digest } = await preview(two);
    const closed = await api("PATCH", `${path}/pulls/${two}`, owner.token, { state: "closed" });
    expect(closed.status).toBe(200);
    expect(await land(two, { expected_plan_digest: plan_digest })).toMatchObject({
      status: 409,
      body: { code: "plan_changed" },
    });
    expect(await land(two)).toMatchObject({ status: 422, body: { code: "wrong_state" } });
    await noLand(one);
  });

  it("refuses a start as a changed plan once a second layer is opened on one", async () => {
    const [one] = await threeLayers();
    const { plan_digest } = await preview(one);
    await branch("d", (await commitAt("a")).sha);
    await commitOn("d", [{ path: "d.txt", content: "d\n" }], "Add d");
    await open("d", "a");
    expect(await land(one, { expected_plan_digest: plan_digest })).toMatchObject({
      status: 409,
      body: { code: "plan_changed" },
    });
    expect(await land(one)).toMatchObject({ status: 422, body: { code: "stack_rejected" } });
    await noLand(one);
  });

  it("answers a dry run's digest for the heads it shows, a layer pushed while it reads them", async () => {
    const [one] = await threeLayers();
    const restore = pushedDuringRead(one, "a");
    let torn: Previewed;
    try {
      torn = await preview(one);
    } finally {
      restore();
    }
    expect(torn.plan?.layers[0]).toEqual({ number: one, head_sha: (await pull(one)).head.sha });
    expect((await preview(one)).plan_digest).toBe(torn.plan_digest);
    await undriven();
    expect((await land(one, { expected_plan_digest: torn.plan_digest })).status).toBe(200);
  });

  it("refuses a start as a changed plan when the layer is merged while the start reads it", async () => {
    const [one] = await threeLayers();
    const { plan_digest } = await preview(one, { up_to_pull: one });
    const restore = duringRead(one, () =>
      api("PUT", `${path}/pulls/${one}/merge`, owner.token, {}),
    );
    try {
      expect(await land(one, { up_to_pull: one, expected_plan_digest: plan_digest })).toMatchObject(
        { status: 409, body: { code: "plan_changed" } },
      );
    } finally {
      restore();
    }
    await noLand(one);
  });

  it("refuses a dry run whose stack is retargeted while it reads the layers", async () => {
    const [one, , three] = await threeLayers();
    const restore = duringRead(one, () =>
      api("PATCH", `${path}/pulls/${three}`, owner.token, { base: "main" }),
    );
    try {
      expect(
        await json(api("POST", `${path}/pulls/${one}/stack/land`, owner.token, { dry_run: true })),
      ).toMatchObject({ status: 409, body: { code: "plan_changed" } });
    } finally {
      restore();
    }
    expect((await preview(one)).plan?.above).toBeNull();
  });

  it("refuses a dry run as a changed plan when the layer it lands up to merges as it is read", async () => {
    const [one] = await threeLayers();
    const restore = duringRead(one, () =>
      api("PUT", `${path}/pulls/${one}/merge`, owner.token, {}),
    );
    try {
      expect(await land(one, { up_to_pull: one, dry_run: true })).toMatchObject({
        status: 409,
        body: { code: "plan_changed" },
      });
    } finally {
      restore();
    }
  });

  it("answers a dry run at the heads it read when a layer is pushed after it is read", async () => {
    const [one] = await threeLayers();
    const read = (await pull(one)).head.sha;
    await inRepo(stub(), (r: RepoDO) => {
      r.stackHooks.afterStatusRead = async (number) => {
        if (number !== one) return;
        r.stackHooks = {};
        await commitOn("a", [{ path: "after.txt", content: "after\n" }], "Push after the read");
      };
    });
    const previewed = await preview(one);
    expect(previewed.plan?.layers[0]).toEqual({ number: one, head_sha: read });
    expect((await pull(one)).head.sha).not.toBe(read);
  });

  it("answers the merge methods the trunk's rules allow, whichever layer is asked", async () => {
    const [, two] = await threeLayers();
    const made = await api("POST", `${path}/rulesets`, owner.token, {
      name: uniqueId("methods"),
      enforcement: "active",
      conditions: { ref_name: { include: ["~DEFAULT_BRANCH"] } },
      rules: [
        {
          type: "pull_request",
          parameters: { required_approving_review_count: 0, allowed_merge_methods: ["squash"] },
        },
      ],
    });
    expect(made.status).toBe(201);
    expect((await preview(two)).plan?.allowed_methods).toEqual(["squash"]);
  });

  it("refuses guards sent with what they do not go with", async () => {
    const [one] = await threeLayers();
    const { plan_digest } = await preview(one);
    const landId = "0".repeat(32);
    for (const body of [
      { dry_run: true, expected_plan_digest: plan_digest },
      { resume: true, expected_plan_digest: plan_digest },
      { expected_land_id: landId },
      { resume: true, expected_revision: 0 },
    ])
      expect(await land(one, body), JSON.stringify(body)).toMatchObject({
        status: 422,
        body: { code: "invalid_input" },
      });
  });

  it("resumes only the land and revision asked for", async () => {
    const [one, two] = await threeLayers();
    await undriven();
    await land(one, { stop_on_layer: two });
    const paused = await drive(one);
    expect(paused).toMatchObject({ state: "paused", pause: { reason: "stop_on_layer" } });
    const { revision } = (
      await json<{ revision: number }>(api("GET", `${path}/pulls/${two}/stack/land`, owner.token))
    ).body;
    expect(await land(two, { resume: true, expected_land_id: "f".repeat(32) })).toMatchObject({
      status: 409,
      body: { code: "land_changed" },
    });
    expect(
      await land(two, {
        resume: true,
        expected_land_id: paused.land_id,
        expected_revision: revision + 1,
      }),
    ).toMatchObject({ status: 409, body: { code: "stale" } });
    expect((await landOf(two)).state).toBe("paused");
    const resumed = await land(two, {
      resume: true,
      expected_land_id: paused.land_id,
      expected_revision: revision,
    });
    expect(resumed.status).toBe(200);
    expect(await drive(one)).toMatchObject({ state: "completed" });
  });

  it("aborts only the land asked for, and tells a finished one apart", async () => {
    const [one, two] = await threeLayers();
    await undriven();
    await land(one, { stop_on_layer: two });
    const paused = await drive(one);
    const abort = (expected_land_id: string) =>
      json<Land & { code?: string }>(
        api("POST", `${path}/pulls/${two}/stack/land/abort`, owner.token, { expected_land_id }),
      );
    expect(await abort("f".repeat(32))).toMatchObject({
      status: 409,
      body: { code: "land_changed" },
    });
    expect((await landOf(two)).state).toBe("paused");
    expect(await abort(paused.land_id)).toMatchObject({ status: 200, body: { state: "aborted" } });
    expect(await abort(paused.land_id)).toMatchObject({
      status: 409,
      body: { code: "land_finished" },
    });
    expect(await land(two, { resume: true, expected_land_id: paused.land_id })).toMatchObject({
      status: 409,
      body: { code: "land_finished" },
    });
  });
});
