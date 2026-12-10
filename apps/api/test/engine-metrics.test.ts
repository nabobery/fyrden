// The engine metrics a push and a clone write: each invocation's subrequests in
// the Worker and in the repository object, the object's active time, and the
// repository's pack count and storage after each commit.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  REPO_STORAGE_GROUPS,
  recordRepoStorage,
  repoStorage,
} from "@fyrden/adapters-cloudflare/git";
import { METRIC_VALUES } from "@fyrden/adapters-cloudflare/obs";
import { fetchPlanMemoryBytes, pushIndexMemoryBytes } from "@fyrden/git-core";
import { beforeEach, describe, expect, inject, it } from "vitest";
import { createApp } from "../src/app.js";
import { fetchBody, parseFetchResponse, recordingMetrics } from "./helpers/fetch-repo.js";
import { basic, ORIGIN } from "./helpers/git-http.js";
import { type PushTarget, pushTarget, RECEIVE } from "./helpers/push.js";
import { pushBody, reportLines, ZERO } from "./helpers/push-fixtures.js";
import { inRepo } from "./helpers/repo-git.js";

const fx = inject("pushFixtures");
const MAIN = "refs/heads/main";
const UPLOAD = "git-upload-pack";

type Points = ReturnType<typeof recordingMetrics>["points"];

let target: PushTarget;
let worker: ReturnType<typeof recordingMetrics>;
let repoObject: ReturnType<typeof recordingMetrics>;

beforeEach(async () => {
  target = await pushTarget();
  worker = recordingMetrics();
  repoObject = recordingMetrics();
  const dataset = repoObject.dataset;
  await inRepo(target.repo.stub, (repo) => {
    repo.metricsDataset = dataset;
  });
});

/** One request through the Worker, its body read and its background work finished. */
async function send(request: Request): Promise<Uint8Array> {
  const ctx = createExecutionContext();
  const response = await createApp().fetch(request, { ...env, METRICS: worker.dataset }, ctx);
  expect(response.status).toBe(200);
  const bytes = new Uint8Array(await response.arrayBuffer());
  await waitOnExecutionContext(ctx);
  return bytes;
}

async function pushC2(): Promise<void> {
  const body = pushBody([{ old: ZERO, new: fx.c2, ref: MAIN }], { pack: fx.packC2 });
  const bytes = await send(
    new Request(`${ORIGIN}${target.path}/${RECEIVE}`, {
      method: "POST",
      headers: {
        "Content-Type": `application/x-${RECEIVE}-request`,
        Authorization: basic(target.owner.token),
        "Content-Length": String(body.length),
      },
      body,
    }),
  );
  expect(reportLines(bytes).report).toEqual(["unpack ok\n", `ok ${MAIN}\n`, "0000"]);
}

const points = (all: Points, name: string) => all.filter((p) => p.name === name);
/** The `invocation` points of `where` (and `op`), each with its named values. */
const invocations = (all: Points, where: string, op?: string) =>
  points(all, "invocation")
    .filter((p) => p.blobs[0] === where && (op === undefined || p.blobs[1] === op))
    .map(
      (p) =>
        ({
          blobs: p.blobs,
          ...Object.fromEntries(
            METRIC_VALUES.invocation.map((name, i) => [name, p.doubles[i] ?? 0]),
          ),
        }) as { blobs: string[] } & Record<(typeof METRIC_VALUES.invocation)[number], number>,
    );
/**
 * A repository's storage by group as the operator query reads it: the latest
 * `git.repo.storage` point, packs then bytes of each group.
 */
function storage(all: Points, repoId: string): Record<string, [number, number]> {
  const latest = points(all, "git.repo.storage")
    .filter((p) => p.blobs[0] === repoId)
    .at(-1);
  const at = (name: string) =>
    latest?.doubles[METRIC_VALUES["git.repo.storage"].indexOf(name as never)];
  return Object.fromEntries(
    REPO_STORAGE_GROUPS.map((g) => [g, [at(`${g}_packs`), at(`${g}_bytes`)]]),
  ) as Record<string, [number, number]>;
}
const sum = (all: Points, name: string, blobs: readonly string[]) =>
  points(all, name)
    .filter((p) => blobs.every((b, i) => b === "*" || p.blobs[i] === b))
    .reduce((n, p) => n + p.value, 0);

describe("engine metrics", () => {
  it("a push writes the Worker's and the object's subrequests, active time and the repository's storage", async () => {
    await pushC2();
    const route = "POST /:owner/:repo/git-receive-pack";

    // The Worker: one invocation, written once, counting its calls to the
    // object, R2 (the body PUT) and D1 (the token and repository lookups).
    const workerCalls = invocations(worker.points, "worker");
    expect(workerCalls.map((p) => p.blobs)).toEqual([
      ["worker", route, "", "account", target.owner.principalId, ""],
    ]);
    expect(sum(worker.points, "do.request", ["RepoDO", "*"])).toBeGreaterThanOrEqual(3); // beginPush, runPush, finalizePush
    expect(sum(worker.points, "do.request", ["OrgDO", "reserveStorage"])).toBe(1);
    const objectCalls = sum(worker.points, "do.request", ["*", "*"]);
    expect(workerCalls[0]?.internal).toBe(
      objectCalls +
        sum(worker.points, "r2.class_a", ["*", "*"]) +
        sum(worker.points, "r2.class_b", ["*", "*"]) +
        sum(worker.points, "d1.query", ["*", "*"]),
    );
    expect(sum(worker.points, "r2.class_a", ["fyrden-git", "put_body"])).toBe(1);

    // The object: each RPC is an invocation with its wall time and its R2 calls.
    const objectInvocations = invocations(repoObject.points, "do");
    const methods = objectInvocations.map((p) => p.blobs[1]);
    expect(methods).toEqual(expect.arrayContaining(["runPush", "finalizePush"]));
    for (const p of objectInvocations) {
      expect(p.blobs[2]).toBe("RepoDO");
      expect(p.active_ms).toBeGreaterThanOrEqual(0);
    }
    expect(invocations(repoObject.points, "do", "runPush")[0]?.internal).toBeGreaterThan(0);

    // The repository after the commit, in one point: one own live pack, with
    // its bytes, and every other group written as zero.
    expect(points(repoObject.points, "git.repo.storage")).toHaveLength(1);
    expect(storage(repoObject.points, target.repo.id)).toEqual({
      live_own: [1, fx.packC2.length / 2],
      live_borrowed: [0, 0],
      pending: [0, 0],
      superseded: [0, 0],
      garbage: [0, 0],
      condemned: [0, 0],
      discarded: [0, 0],
      fetch: [0, 0],
    });
    expect(sum(repoObject.points, "git.push", ["committed", "pushes"])).toBe(1);

    // Each indexing phase was admitted to the object's memory at once: one point
    // each for its wait and its share, from the invocation that ran it.
    const waits = points(repoObject.points, "memory.share_wait_ms");
    expect(waits.length).toBeGreaterThan(0);
    for (const p of waits)
      expect([...p.blobs, p.value]).toEqual(["push_index", "granted", "false", 0]);
    const shares = points(repoObject.points, "memory.share_bytes");
    expect(shares.map((p) => [...p.blobs, p.value])).toEqual(
      waits.map(() => ["push_index", "granted", "false", pushIndexMemoryBytes()]),
    );
  });

  it("a clone writes its subrequests once the body has been sent", async () => {
    await pushC2();
    worker.points.length = 0;
    repoObject.points.length = 0;
    const bytes = await send(
      new Request(`${ORIGIN}${target.path}/${UPLOAD}`, {
        method: "POST",
        headers: {
          "Content-Type": `application/x-${UPLOAD}-request`,
          "Git-Protocol": "version=2",
          Authorization: basic(target.owner.token),
        },
        body: fetchBody([`want ${fx.c2}`, "ofs-delta", "no-progress", "done"]),
      }),
    );
    expect(parseFetchResponse(bytes).pack).toBeDefined();

    // The Worker's count includes the R2 reads made while the body streamed
    // and the lease release after it.
    const workerCalls = invocations(worker.points, "worker");
    expect(workerCalls.map((p) => p.blobs)).toEqual([
      ["worker", "POST /:owner/:repo/git-upload-pack", "", "account", target.owner.principalId, ""],
    ]);
    const streamed = sum(worker.points, "git.fetch.calls", ["worker", "r2"]);
    expect(streamed).toBeGreaterThan(0);
    expect(sum(worker.points, "do.request", ["RepoDO", "planFetch"])).toBe(1);
    expect(sum(worker.points, "do.request", ["RepoDO", "releaseFetchLease"])).toBe(1);
    expect(workerCalls[0]?.internal).toBe(
      sum(worker.points, "do.request", ["*", "*"]) +
        sum(worker.points, "r2.class_b", ["*", "*"]) +
        sum(worker.points, "d1.query", ["*", "*"]),
    );

    // The object's plan: its R2 reads match what it reported to the Worker.
    const plans = invocations(repoObject.points, "do", "planFetch");
    expect(plans.map((p) => p.blobs.slice(0, 3))).toEqual([["do", "planFetch", "RepoDO"]]);
    expect(plans[0]?.internal).toBe(sum(worker.points, "git.fetch.calls", ["do", "r2"]));

    // The plan's admission to the object's memory, granted at once.
    const waits = points(repoObject.points, "memory.share_wait_ms");
    expect(waits.map((p) => [...p.blobs, p.value])).toEqual([
      ["fetch_plan", "granted", "false", 0],
    ]);
    const shares = points(repoObject.points, "memory.share_bytes");
    expect(shares.map((p) => p.blobs)).toEqual([["fetch_plan", "granted", "false"]]);
    expect(shares[0]?.value).toBeGreaterThanOrEqual(fetchPlanMemoryBytes());
  });

  it("reads a group back as zero once its last pack leaves it", async () => {
    await pushC2();
    const repoId = target.repo.id;
    await inRepo(target.repo.stub, ({ git }) => {
      const packId = crypto.randomUUID();
      git.context.storage.sql.exec(
        `INSERT INTO packs (pack_id, network_id, r2_key, origin, kind, state, bytes, created_at, last_touched_at)
         VALUES (?, ?, 'net/x/p/y.pack', 'own', 'receive', 'superseded', 100, 0, 0)`,
        packId,
        git.networkId(),
      );
      recordRepoStorage(git, repoId);
      git.context.storage.sql.exec("UPDATE packs SET state = 'deleted' WHERE pack_id = ?", packId);
      recordRepoStorage(git, repoId);
    });
    const written = points(repoObject.points, "git.repo.storage");
    expect(written.at(-2)?.blobs).toEqual([repoId]);
    expect(storage(written.slice(0, -1), repoId).superseded).toEqual([1, 100]);
    expect(storage(repoObject.points, repoId).superseded).toEqual([0, 0]);
    expect(storage(repoObject.points, repoId).live_own).toEqual([1, fx.packC2.length / 2]);
  });

  it("groups the repository's packs by state, origin and kind, leaving deleted packs out", async () => {
    const groups = await inRepo(target.repo.stub, ({ git }) => {
      const networkId = git.networkId();
      const add = (
        state: string,
        bytes: number | null,
        extra: { origin?: string; kind?: string } = {},
      ) =>
        git.context.storage.sql.exec(
          `INSERT INTO packs (pack_id, network_id, r2_key, origin, kind, state, bytes, created_at, last_touched_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0)`,
          crypto.randomUUID(),
          networkId,
          "net/x/p/y.pack",
          extra.origin ?? "own",
          extra.kind ?? "receive",
          state,
          bytes,
        );
      add("live", 10);
      add("live", 20, { kind: "compact" });
      add("live", 5, { origin: "borrowed" });
      add("indexing", null);
      add("indexed", 7);
      add("superseded", 100);
      add("garbage", 3, { kind: "garbage" });
      add("condemned", 4);
      add("discarded", 1);
      add("deleted", 1_000);
      add("indexing", 50, { kind: "fetch" });
      return repoStorage(git);
    });
    expect(Object.fromEntries(groups.map((g) => [g.group, [g.packs, g.bytes]]))).toEqual({
      live_own: [2, 30],
      live_borrowed: [1, 5],
      pending: [2, 7],
      superseded: [1, 100],
      garbage: [1, 3],
      condemned: [1, 4],
      discarded: [1, 1],
      fetch: [1, 50],
    });
  });
});
