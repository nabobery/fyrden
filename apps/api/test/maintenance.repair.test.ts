// A repository an earlier collection damaged: the collection decided pack
// by pack, so a thin pack's base went out of the live set with its
// completion pack while the thin pack stayed live. Maintenance stops on it
// (`storage damaged`); the retire job then repairs it while the base's
// bytes are still readable, writing the base whole into a new live pack of
// the thin pack's unit and clearing the stop. Slices and alarms are run
// explicitly; nothing waits on time.
import { env } from "cloudflare:workers";
import { createClockBlockCache, createWorkersZlib } from "@fyrden/adapters-cloudflare";
import { packObjectKey, type RepoGitStorage } from "@fyrden/adapters-cloudflare/git";
import { createLogger } from "@fyrden/adapters-cloudflare/obs";
import {
  oidFromHex,
  oidToHex,
  PackBuilder,
  PackIdx,
  parseCommit,
  parseTree,
} from "@fyrden/git-core";
import { describe, expect, inject, it } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { openLiveReader } from "../src/git/live-reader.js";
import { maintenanceHandlers } from "../src/git/maintenance/handlers.js";
import { maintenanceStopped } from "../src/git/maintenance/schedule.js";
import { collectionBegins } from "../src/network/pull-import.js";
import { DAY, moveRef } from "./helpers/gc.js";
import { advance, now, setPolicy } from "./helpers/maintenance.js";
import { pushBody, reportLines, ZERO } from "./helpers/push-fixtures.js";
import { inRepo, newRepo } from "./helpers/repo-git.js";

type Stub = DurableObjectStub<RepoDO>;
type JobId = "repack" | "gc" | "reachability" | "retire-packs";

const fx = inject("pushFixtures");
const MAIN = "refs/heads/main";
const REWRITE = "refs/heads/rewrite";
const MORE = "refs/heads/more";

async function push(stub: Stub, bytes: Uint8Array) {
  const begun = await stub.beginPush({ principal: "usr_repair", tokenId: "tok_repair" });
  if (!begun.ok) throw new Error(begun.error);
  await env.GIT.put(begun.bodyKey, bytes);
  let progress = await stub.runPush(begun.uploadId, bytes.length, 10_000);
  for (let i = 0; progress.state === "indexing" && i < 100; i++)
    progress = await stub.pushStatus(begun.uploadId, 10_000);
  const response =
    progress.state === "done"
      ? progress.response
      : await stub.finalizePush(begun.uploadId, {
          tokenId: "tok_repair",
          decidedAt: await now(stub),
        });
  return reportLines(response).report;
}

const ok = (ref: string) => ["unpack ok\n", `ok ${ref}\n`, "0000"];

interface Slice {
  readonly state: string;
  readonly lastError: string | null;
  readonly errors: readonly Record<string, unknown>[];
  readonly metrics: readonly { name: string; tags: Record<string, string>; n: number }[];
}

/**
 * Runs one slice of the job as its alarm would (a job not queued is queued
 * only if it never ran: a failed one stays failed), recording the error
 * log lines and metric points of the slice.
 */
function slice(stub: Stub, jobId: JobId): Promise<Slice> {
  return inRepo(stub, async (repo) => {
    const { git } = repo;
    if (jobId === "retire-packs" && !git.jobs.get(jobId)) git.jobs.ensure("retire_packs", jobId);
    const errors: Record<string, unknown>[] = [];
    const metrics: Slice["metrics"][number][] = [];
    const context = git.context as { metrics: RepoGitStorage["context"]["metrics"] };
    const before = context.metrics;
    context.metrics = {
      count: ((name: string, tags: Record<string, string> = {}, n = 1) => {
        metrics.push({ name, tags, n });
        (before.count as (name: string, tags: Record<string, string>, n: number) => void)(
          name,
          tags,
          n,
        );
      }) as RepoGitStorage["context"]["metrics"]["count"],
    };
    try {
      const handlers = maintenanceHandlers(git, {
        policy: () => repo.maintenance,
        log: createLogger({ test: "maintenance.repair" }, (level, line) => {
          if (level === "error") errors.push(JSON.parse(line) as Record<string, unknown>);
        }),
        retire: repo.retireOptions,
        gc: repo.gcHooks,
        roots: () => repo.gcRoots(),
        heldRoots: () => repo.gcRunRoots(),
        collectionBegins: () => collectionBegins(git),
      });
      const kind = jobId === "retire-packs" ? "retire_packs" : jobId;
      await git.jobs.runJob(jobId, handlers[kind] as never, git.memory, 0);
    } finally {
      context.metrics = before;
    }
    const row = git.context.storage.sql
      .exec<{ state: string; last_error: string | null }>(
        "SELECT state, last_error FROM jobs WHERE job_id = ?",
        jobId,
      )
      .one();
    return { state: row.state, lastError: row.last_error, errors, metrics };
  });
}

/** Runs slices until the job is no longer queued (or `max` ran); the last one. */
async function settle(stub: Stub, jobId: JobId, max = 50): Promise<Slice> {
  let last: Slice | undefined;
  for (let i = 0; i < max; i++) {
    last = await slice(stub, jobId);
    if (last.state !== "queued") break;
  }
  return last as Slice;
}

const queue = (stub: Stub, kind: "repack" | "gc" | "reachability") =>
  inRepo(stub, ({ git }) => {
    git.jobs.ensure(kind, kind);
  });

/**
 * Two thin pushes whose deltas name c1's a.txt as base, then what a
 * collection deciding pack by pack left: main deleted, and its pack and
 * both completion packs (the only other copies of the base) out of the
 * live set, in `state`. Repack combines every unit it finds.
 */
async function damaged(state: "superseded" | "garbage" | "condemned") {
  const { stub } = await newRepo();
  await setPolicy(stub, { geometricFactor: 1_000 });
  expect(
    await push(stub, pushBody([{ old: ZERO, new: fx.c2, ref: MAIN }], { pack: fx.packC2 })),
  ).toEqual(ok(MAIN));
  expect(
    await push(
      stub,
      pushBody([{ old: ZERO, new: fx.orphan, ref: REWRITE }], { pack: fx.packOrphanThinOnC2 }),
    ),
  ).toEqual(ok(REWRITE));
  expect(
    await push(
      stub,
      pushBody([{ old: ZERO, new: fx.orphanChild, ref: MORE }], {
        pack: fx.packOrphanChildThinOnC2,
      }),
    ),
  ).toEqual(ok(MORE));
  await moveRef(stub, MAIN, fx.c2, null);
  const out = await inRepo(stub, ({ git }) => {
    const live = git.registry.inState("live");
    const completions = live.filter((p) => p.kind === "completion");
    const thin = live.filter((p) => p.kind === "receive" && git.registry.unitOf(p).length > 1);
    const main = live.find((p) => p.kind === "receive" && git.registry.unitOf(p).length === 1);
    if (completions.length !== 2 || thin.length !== 2 || !main)
      throw new Error(`unexpected packs ${JSON.stringify(live.map((p) => p.kind))}`);
    for (const pack of [main, ...completions]) {
      git.registry.transition(
        pack.packId,
        ["live"],
        state === "garbage" ? "garbage" : "superseded",
      );
      if (state === "condemned") git.registry.transition(pack.packId, ["superseded"], "condemned");
    }
    return {
      main: main.packId,
      completions: completions.map((p) => p.packId),
      thinUnits: thin.map((p) => p.unitId),
    };
  });
  return { stub, ...out };
}

/**
 * Every object the refs reach, read through the live view (a `git fsck`
 * of reachability): the oids that fail, with the error.
 */
const unreadableReachable = (stub: Stub) =>
  inRepo(stub, async ({ git }) => {
    const reader = await openLiveReader(
      { git, memoryBlocks: createClockBlockCache() },
      { deltaBaseCacheBytes: 1 << 20, maxCacheCalls: 0 },
    );
    if (!reader) throw new Error("no live packs");
    const failed: string[] = [];
    const seen = new Set<string>();
    const pending = [...git.refStore.readRefsSync().refs.values()].map(oidToHex);
    try {
      for (let hex = pending.pop(); hex !== undefined; hex = pending.pop()) {
        if (seen.has(hex)) continue;
        seen.add(hex);
        const found = await reader.readObject(oidFromHex(hex)).catch((e: unknown) => {
          failed.push(`${hex}: ${e instanceof Error ? e.message : String(e)}`);
          return undefined;
        });
        if (!found) {
          if (!failed.some((f) => f.startsWith(hex))) failed.push(`${hex}: missing`);
          continue;
        }
        if (found.type === "commit") {
          const commit = parseCommit(found.bytes).value;
          pending.push(oidToHex(commit.tree), ...commit.parents.map(oidToHex));
        } else if (found.type === "tree") {
          for (const entry of parseTree(found.bytes).value)
            if (entry.mode !== 0o160000) pending.push(oidToHex(entry.oid));
        }
      }
    } finally {
      reader.release();
    }
    return { failed, read: seen.size };
  });

/** How long until the job is due. */
const dueIn = (stub: Stub, jobId: string) =>
  inRepo(
    stub,
    ({ git }) =>
      git.context.storage.sql
        .exec<{ due: number }>(
          "SELECT next_run_at - ? AS due FROM jobs WHERE job_id = ?",
          git.context.now(),
          jobId,
        )
        .one().due,
  );

/** The objects each live pack's index lists (a thin pack is not parsed whole). */
const liveObjects = (stub: Stub) =>
  inRepo(stub, async ({ git }) => {
    const out: { packId: string; kind: string; unitId: string | null; oids: string[] }[] = [];
    for (const p of git.registry.inState("live")) {
      const object = await git.bucket.get(packObjectKey(p.networkId, p.packId, "idx"));
      if (!object) throw new Error(`no index for ${p.packId}`);
      const idx = PackIdx.parse(new Uint8Array(await object.arrayBuffer()));
      const oids = Array.from({ length: idx.count }, (_, k) => oidToHex(idx.oidAt(k))).sort();
      out.push({ packId: p.packId, kind: p.kind, unitId: p.unitId, oids });
    }
    return out;
  });

describe("repairing a repository an earlier collection damaged", () => {
  it.each(["superseded", "garbage", "condemned"] as const)(
    "writes the base from a %s completion pack into a live pack, clears the stop, and the repack completes",
    async (state) => {
      const { stub, thinUnits } = await damaged(state);
      await queue(stub, "repack");
      const stopped = await settle(stub, "repack");
      expect(stopped.state).toBe("failed");
      expect(stopped.lastError).toMatch(
        new RegExp(`^storage damaged: repack write, .*missing-base.*${fx.aBlob}`),
      );
      expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(true);

      await setPolicy(stub, { geometricFactor: 1_000, gcDelayMs: 5 * 60_000 });
      const repair = await slice(stub, "retire-packs");
      expect(repair.errors).toEqual([]);
      expect(repair.metrics).toContainEqual({
        name: "git.maintenance",
        tags: { job: "repair", what: "repaired" },
        n: 1,
      });
      expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(false);
      const repaired = (await liveObjects(stub)).filter((p) => p.oids.includes(fx.aBlob));
      // One copy in each thin pack's unit: both need it, and either unit may be collected alone.
      expect(repaired.map((p) => p.oids)).toEqual([[fx.aBlob], [fx.aBlob]]);
      expect(repaired.map((p) => p.unitId).sort()).toEqual([...thinUnits].sort());
      // The repaired pack is never flagged all-reachable: its base is reached by no ref.
      expect(
        await inRepo(
          stub,
          ({ git }) =>
            git.context.storage.sql
              .exec<{ n: number }>(
                "SELECT count(*) AS n FROM packs WHERE all_reachable = 1 AND kind = 'gc'",
              )
              .one().n,
        ),
      ).toBe(0);

      // A collection follows (a run the stop ended may have taken a pull import's request).
      expect(
        await inRepo(stub, ({ git }) =>
          git.context.storage.sql
            .exec<{ state: string; due: number }>(
              "SELECT state, next_run_at - ? AS due FROM jobs WHERE job_id = 'gc'",
              git.context.now(),
            )
            .one(),
        ),
      ).toMatchObject({ state: "queued", due: expect.toSatisfy((ms: number) => ms <= 5 * 60_000) });

      expect((await settle(stub, "repack")).state).toBe("done");
      const fsck = await unreadableReachable(stub);
      expect(fsck.failed).toEqual([]);
      expect(fsck.read).toBeGreaterThan(5);
    },
  );

  it("keeps the stop when the base is readable in no pack: one error line, once", async () => {
    const { stub, main, completions } = await damaged("condemned");
    await inRepo(stub, async ({ git }) => {
      for (const packId of [main, ...completions]) {
        const row = git.registry.get(packId);
        if (!row) throw new Error(`no pack ${packId}`);
        await git.bucket.delete([row.r2Key, packObjectKey(row.networkId, packId, "idx")]);
        git.context.storage.sql.exec("DELETE FROM packs WHERE pack_id = ?", packId).toArray();
      }
    });
    await queue(stub, "repack");
    expect((await settle(stub, "repack")).state).toBe("failed");

    const first = await slice(stub, "retire-packs");
    expect(first.errors).toHaveLength(1);
    expect(first.errors[0]).toMatchObject({
      msg: "maintenance stays stopped: damaged storage cannot be repaired",
      jobs: ["repack"],
      objects: [fx.aBlob],
    });
    expect(first.metrics).toContainEqual({
      name: "git.maintenance",
      tags: { job: "repair", what: "unrepairable" },
      n: 1,
    });
    const row = await inRepo(stub, ({ git }) => ({
      stopped: maintenanceStopped(git),
      repack: git.jobs.get("repack")?.state,
      packs: git.registry.inState("live").map((p) => p.kind),
    }));
    expect(row).toEqual({ stopped: true, repack: "failed", packs: ["receive", "receive"] });
    expect(
      await inRepo(
        stub,
        ({ git }) =>
          git.context.storage.sql
            .exec<{ last_error: string }>("SELECT last_error FROM jobs WHERE job_id = 'repack'")
            .one().last_error,
      ),
    ).toMatch(
      new RegExp(
        `^storage damaged: repack write, .*; not repairable: ${fx.aBlob} is readable in no pack$`,
      ),
    );

    // Not tried, nor reported, again.
    await inRepo(stub, ({ git }) => git.jobs.ensure("retire_packs", "retire-packs"));
    const second = await slice(stub, "retire-packs");
    expect(second.errors).toEqual([]);
    expect(second.metrics.filter((m) => m.tags.job === "repair")).toEqual([]);
    expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(true);
  });

  it("keeps the stop when the only copy's bytes do not hash to the object's id", async () => {
    const { stub, main, completions } = await damaged("condemned");
    await inRepo(stub, async ({ git }) => {
      git.context.storage.sql.exec("DELETE FROM packs WHERE pack_id = ?", main).toArray();
      // Each completion pack's entry for the base holds other bytes under the base's id.
      for (const packId of completions) {
        const row = git.registry.get(packId);
        if (!row) throw new Error(`no pack ${packId}`);
        const chunks: Uint8Array[] = [];
        const builder = await PackBuilder.start(1, {
          sink: {
            write: async (chunk) => {
              chunks.push(chunk.slice());
            },
          },
          zlib: createWorkersZlib(),
          memory: git.memory,
        });
        await builder.addObject(
          "blob",
          new TextEncoder().encode("not the base\n"),
          oidFromHex(fx.aBlob),
        );
        const pack = await builder.finish();
        const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
        let at = 0;
        for (const c of chunks) {
          bytes.set(c, at);
          at += c.length;
        }
        await git.bucket.put(row.r2Key, bytes);
        await git.bucket.put(packObjectKey(row.networkId, packId, "idx"), pack.idx.bytes);
        git.context.storage.sql
          .exec("UPDATE packs SET bytes = ? WHERE pack_id = ?", bytes.length, packId)
          .toArray();
        pack.release();
        builder.release();
      }
    });
    await queue(stub, "repack");
    expect((await settle(stub, "repack")).state).toBe("failed");
    const repair = await slice(stub, "retire-packs");
    expect(repair.errors).toHaveLength(1);
    expect(repair.errors[0]).toMatchObject({ objects: [fx.aBlob] });
    expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(true);
    expect((await liveObjects(stub)).flatMap((p) => p.oids)).not.toContain(fx.aBlob);
  });

  it("keeps condemned bytes past their retention while a repair waits, then retires them", async () => {
    const { stub, completions } = await damaged("condemned");
    await queue(stub, "repack");
    expect((await settle(stub, "repack")).state).toBe("failed");
    // The repair cannot read an index for now (an R2 error).
    const restore = await inRepo(stub, ({ git }) => {
      const bucket = git.bucket;
      (git as { bucket: R2Bucket }).bucket = new Proxy(bucket, {
        get(target, key, receiver) {
          const value = Reflect.get(target, key, receiver);
          if (key !== "get") return typeof value === "function" ? value.bind(target) : value;
          return (name: string, options?: R2GetOptions) =>
            name.endsWith(".idx")
              ? Promise.reject(new Error("R2 is unavailable"))
              : target.get(name, options);
        },
      });
      return () => {
        (git as { bucket: R2Bucket }).bucket = bucket;
      };
    });
    // Tried again within 10 minutes, though nothing is due for retiring for 30 days.
    const early = await slice(stub, "retire-packs");
    expect(early.state).toBe("queued");
    expect(await dueIn(stub, "retire-packs")).toBeLessThanOrEqual(10 * 60_000);
    await advance(stub, 31 * DAY);
    const waiting = await slice(stub, "retire-packs");
    expect(waiting.state).toBe("queued");
    const kept = await inRepo(stub, async ({ git }) => {
      const out: string[] = [];
      for (const packId of completions) {
        const row = git.registry.get(packId);
        if (row?.state === "condemned" && (await env.GIT.head(row.r2Key))) out.push(packId);
      }
      return out;
    });
    expect(kept.sort()).toEqual([...completions].sort());
    expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(true);
    await inRepo(stub, () => restore());

    const repaired = await slice(stub, "retire-packs");
    expect(repaired.metrics).toContainEqual({
      name: "git.maintenance",
      tags: { job: "repair", what: "repaired" },
      n: 1,
    });
    expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(false);
    const states = () =>
      inRepo(stub, ({ git }) => completions.map((id) => git.registry.get(id)?.state ?? "gone"));
    // Kept while their units' thin packs are live; retired as usual once a repack replaced those.
    expect(await states()).toEqual(["condemned", "condemned"]);
    expect((await settle(stub, "repack")).state).toBe("done");
    await settle(stub, "retire-packs");
    expect(await states()).toEqual(["gone", "gone"]);
  });

  it("keeps the stop waiting when a kept index's body cannot be read for now", async () => {
    const { stub, main, completions } = await damaged("condemned");
    await queue(stub, "repack");
    expect((await settle(stub, "repack")).state).toBe("failed");
    const restore = await inRepo(stub, ({ git }) => {
      const bucket = git.bucket;
      const failing = [main, ...completions].map((id) => {
        const row = git.registry.get(id);
        return row && packObjectKey(row.networkId, row.packId, "idx");
      });
      (git as { bucket: R2Bucket }).bucket = new Proxy(bucket, {
        get(target, key, receiver) {
          const value = Reflect.get(target, key, receiver);
          if (key !== "get") return typeof value === "function" ? value.bind(target) : value;
          return async (name: string, options?: R2GetOptions) => {
            const object = await target.get(name, options);
            if (!object || !failing.includes(name)) return object;
            // The object is found; reading its body fails.
            return {
              size: object.size,
              arrayBuffer: () => Promise.reject(new Error("the body stream was cut")),
            } as unknown as R2ObjectBody;
          };
        },
      });
      return () => {
        (git as { bucket: R2Bucket }).bucket = bucket;
      };
    });
    const early = await slice(stub, "retire-packs");
    expect(early.errors).toEqual([]);
    expect(early.state).toBe("queued");
    expect(await dueIn(stub, "retire-packs")).toBeLessThanOrEqual(10 * 60_000);
    const stop = await inRepo(stub, ({ git }) =>
      git.context.storage.sql
        .exec<{ state: string; last_error: string }>(
          "SELECT state, last_error FROM jobs WHERE job_id = 'repack'",
        )
        .one(),
    );
    expect(stop.state).toBe("failed");
    expect(stop.last_error).not.toContain("not repairable");
    await inRepo(stub, () => restore());
    const repaired = await slice(stub, "retire-packs");
    expect(repaired.errors).toEqual([]);
    expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(false);
  });

  it("writes only what the previous release reads: no job row, a stop it requeues", async () => {
    const { stub, main, completions } = await damaged("condemned");
    await inRepo(stub, ({ git }) => {
      for (const packId of [main, ...completions])
        git.context.storage.sql.exec("DELETE FROM packs WHERE pack_id = ?", packId).toArray();
    });
    await queue(stub, "repack");
    expect((await settle(stub, "repack")).state).toBe("failed");
    const jobs = () =>
      inRepo(stub, ({ git }) =>
        git.context.storage.sql
          .exec<{ job_id: string; kind: string }>("SELECT job_id, kind FROM jobs ORDER BY job_id")
          .toArray()
          .map((r) => `${r.kind} ${r.job_id}`),
      );
    const before = await jobs();
    await slice(stub, "retire-packs");
    // The retire job (whose cursor the repair leaves alone) was already there: no new job row,
    // so no kind the previous release would not run (it re-arms its alarm for any queued row).
    expect(await jobs()).toEqual(before);
    expect(
      await inRepo(stub, ({ git }) => git.jobs.get("retire-packs")?.cursor ?? null),
    ).toBeNull();
    // The previous release has no stop: its scheduling queues the failed job again, marked or not.
    const requeued = await inRepo(stub, ({ git }) => {
      git.jobs.ensure("repack", "repack", { runAt: git.context.now() });
      return git.context.storage.sql
        .exec<{ state: string; attempts: number; last_error: string | null }>(
          "SELECT state, attempts, last_error FROM jobs WHERE job_id = 'repack'",
        )
        .one();
    });
    expect(requeued).toEqual({ state: "queued", attempts: 0, last_error: null });
  });

  it("repairs one stop after another while every base a live unit may need is kept", async () => {
    const { stub } = await newRepo();
    await setPolicy(stub, { geometricFactor: 1_000 });
    for (const [command, pack] of [
      [{ old: ZERO, new: fx.c2, ref: MAIN }, fx.packC2],
      [{ old: fx.c2, new: fx.wide, ref: MAIN }, fx.packWideOnC2],
      [{ old: ZERO, new: fx.orphan, ref: REWRITE }, fx.packOrphanThinOnC2],
      [{ old: ZERO, new: fx.twoBases, ref: MORE }, fx.packTwoBasesThinOnWide],
    ] as const)
      expect(await push(stub, pushBody([command], { pack }))).toEqual(ok(command.ref));
    await moveRef(stub, MAIN, fx.wide, null);
    await inRepo(stub, ({ git }) => {
      for (const pack of git.registry.inState("live")) {
        if (pack.kind === "receive" && git.registry.unitOf(pack).length > 1) continue;
        git.registry.transition(pack.packId, ["live"], "superseded");
        git.registry.transition(pack.packId, ["superseded"], "condemned");
      }
    });
    await queue(stub, "repack");
    const stopped = await settle(stub, "repack");
    expect(stopped.lastError).toMatch(/^storage damaged: repack write/);
    // Past the retention: each retire pass could delete every condemned pack.
    await advance(stub, 31 * DAY);
    for (let round = 0; round < 5; round++) {
      const repair = await slice(stub, "retire-packs");
      expect(repair.errors).toEqual([]);
      if ((await settle(stub, "repack")).state === "done") break;
    }
    expect(await inRepo(stub, ({ git }) => git.jobs.get("repack")?.state)).toBe("done");
    expect((await unreadableReachable(stub)).failed).toEqual([]);
  });

  it("keeps a stop whose live bytes fail their check: a copy of a missing object cannot mend it", async () => {
    const { stub } = await damaged("condemned");
    await inRepo(stub, ({ git }) => {
      const now = git.context.now();
      git.context.storage.sql
        .exec(
          `INSERT INTO jobs (job_id, kind, state, next_run_at, last_error, created_at, updated_at)
           VALUES ('reachability', 'reachability', 'failed', ?1, ?2, ?1, ?1)
           ON CONFLICT (job_id) DO UPDATE SET state = 'failed', last_error = excluded.last_error`,
          now,
          `storage damaged: reachability mark, reading packs P: corrupt-source: object ${fx.orphanBlob} read back with other contents`,
        )
        .toArray();
    });
    const repair = await slice(stub, "retire-packs");
    expect(repair.errors).toHaveLength(1);
    expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(true);
    expect(await inRepo(stub, ({ git }) => git.jobs.get("reachability")?.state)).toBe("failed");
  });

  it("skips a kept pack whose index does not parse and repairs from another copy", async () => {
    const { stub, completions } = await damaged("condemned");
    await inRepo(stub, async ({ git }) => {
      const row = git.registry.get(completions[0] as string);
      if (!row) throw new Error("no completion pack");
      await git.bucket.put(packObjectKey(row.networkId, row.packId, "idx"), new Uint8Array(64));
    });
    await queue(stub, "repack");
    expect((await settle(stub, "repack")).state).toBe("failed");
    const repair = await slice(stub, "retire-packs");
    expect(repair.errors).toEqual([]);
    expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(false);
    expect((await settle(stub, "repack")).state).toBe("done");
    expect((await unreadableReachable(stub)).failed).toEqual([]);
  });
});
