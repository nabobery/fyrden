// Maintenance jobs that fail: stored data that is damaged (a missing delta
// base, a corrupt entry, a reachable object missing) ends the job `failed`
// at once with what was found, and stops repack, collection and the
// reachability check for the repository until the stop is cleared; any
// other failure retries with backoff, starting the run again from nothing
// after repeated failures, until the job's attempts are spent. Slices are
// run one at a time, explicitly; nothing waits on an alarm.
import {
  DEFAULT_JOB_POLICY,
  FinalJobError,
  type Job,
  type JobHandler,
  newUlid,
  packObjectKey,
  type RepoGitStorage,
  type SliceResult,
} from "@fyrden/adapters-cloudflare/git";
import { createLogger } from "@fyrden/adapters-cloudflare/obs";
import { type Oid, oidFromHex, PackError, type PackId, PackWriteError } from "@fyrden/git-core";
import { describe, expect, inject, it } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { damageFound, stopOnDamage } from "../src/git/maintenance/damage.js";
import { maintenanceHandlers } from "../src/git/maintenance/handlers.js";
import { MarkSession, markName } from "../src/git/maintenance/mark.js";
import {
  clearMaintenanceStop,
  maintenanceStopped,
  maintenanceStops,
  scheduleAfterCommit,
  scheduleGc,
} from "../src/git/maintenance/schedule.js";
import { scratchRun } from "../src/git/maintenance/storage.js";
import { beginDetach } from "../src/network/detach.js";
import { collectionCompletes } from "../src/network/pull-import.js";
import { api, json, user } from "./helpers/api.js";
import { loadFixture } from "./helpers/fetch-repo.js";
import { DAY, gcRepo, inState, minus, moveRef, objectsOf } from "./helpers/gc.js";
import { advance, packStates, runJob, setPolicy, testPolicy } from "./helpers/maintenance.js";
import { type ReleaseRepo, releaseRepo } from "./helpers/releases.js";
import { inRepo, newRepo } from "./helpers/repo-git.js";

type Stub = DurableObjectStub<RepoDO>;
type JobId = "repack" | "gc" | "reachability";

const fixtures = inject("fetchFixtures");

/** What one slice left: the job's row, and the error log lines and metric points of the slice. */
interface Step {
  readonly state: string;
  readonly attempts: number;
  /** How long after the slice recorded its result the job is due again. */
  readonly dueInMs: number;
  readonly cursor: boolean;
  readonly lastError: string | null;
  readonly errors: readonly Record<string, unknown>[];
  readonly metrics: readonly { name: string; tags: Record<string, string>; n: number }[];
}

/**
 * Runs one slice of a queued job, as its alarm would, without queueing it
 * again once it ended (unlike `runJob`, which re-`ensure`s a failed job).
 */
function slice(
  stub: Stub,
  jobId: JobId,
  wrap?: (git: RepoGitStorage, handler: JobHandler) => JobHandler,
): Promise<Step> {
  return inRepo(stub, async (repo) => {
    const { git } = repo;
    const errors: Record<string, unknown>[] = [];
    const metrics: Step["metrics"][number][] = [];
    const context = git.context as { metrics: RepoGitStorage["context"]["metrics"] };
    const before = context.metrics;
    context.metrics = {
      count: ((name: string, tags: Record<string, string> = {}, value: unknown = 1) => {
        metrics.push({ name, tags, n: typeof value === "number" ? value : 1 });
        (before.count as (name: string, tags: Record<string, string>, value: unknown) => void)(
          name,
          tags,
          value,
        );
      }) as unknown as RepoGitStorage["context"]["metrics"]["count"],
    };
    try {
      const handlers = maintenanceHandlers(git, {
        policy: () => repo.maintenance,
        log: createLogger({ test: "maintenance.failures" }, (level, line) => {
          if (level === "error") errors.push(JSON.parse(line) as Record<string, unknown>);
        }),
        gc: repo.gcHooks,
        roots: () => repo.gcRoots(),
        heldRoots: () => repo.gcRunRoots(),
        collectionCompletes: (beganAt) => collectionCompletes(git, beganAt),
      });
      const handler = handlers[jobId] as JobHandler;
      await git.jobs.runJob(jobId, wrap ? wrap(git, handler) : handler, git.memory, 0);
    } finally {
      context.metrics = before;
    }
    const row = git.context.storage.sql
      .exec<{
        state: string;
        attempts: number;
        next_run_at: number;
        updated_at: number;
        cursor: ArrayBuffer | null;
        last_error: string | null;
      }>(
        "SELECT state, attempts, next_run_at, updated_at, cursor, last_error FROM jobs WHERE job_id = ?",
        jobId,
      )
      .one();
    return {
      state: row.state,
      attempts: row.attempts,
      dueInMs: row.next_run_at - row.updated_at,
      cursor: row.cursor !== null,
      lastError: row.last_error,
      errors,
      metrics,
    };
  });
}

/** Runs slices until the job is no longer queued or `max` ran. */
async function slices(
  stub: Stub,
  jobId: JobId,
  max: number,
  between?: (step: Step) => Promise<void>,
): Promise<Step[]> {
  const steps: Step[] = [];
  while (steps.length < max) {
    const step = await slice(stub, jobId);
    steps.push(step);
    if (step.state !== "queued") break;
    await between?.(step);
  }
  return steps;
}

/** Makes reading any pack's `.idx` from the bucket throw what `fault` gives (or read as usual on undefined). */
const breakIndexReads = (stub: Stub, fault: () => Error | undefined) =>
  inRepo(stub, ({ git }) => {
    const bucket = git.bucket;
    const get = bucket.get.bind(bucket);
    (git as { bucket: R2Bucket }).bucket = new Proxy(bucket, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (key !== "get") return typeof value === "function" ? value.bind(target) : value;
        return (name: string, options?: R2GetOptions) => {
          const error = name.endsWith(".idx") ? fault() : undefined;
          if (error) return Promise.reject(error);
          return get(name, options);
        };
      },
    });
  });

/** Makes every range read of a pack's bytes throw what `fault` gives (index reads still work). */
const breakPackReads = (stub: Stub, fault: () => Error) =>
  inRepo(stub, ({ git }) => {
    (git.packStore as { openRange: RepoGitStorage["packStore"]["openRange"] }).openRange = () =>
      Promise.reject(fault());
  });

/** Runs `around` in place of every bucket `method` call, with the real call to make (or not). */
const wrapBucket = <M extends "delete" | "list">(
  stub: Stub,
  method: M,
  around: (
    git: RepoGitStorage,
    call: () => ReturnType<R2Bucket[M]>,
    args: readonly unknown[],
  ) => ReturnType<R2Bucket[M]>,
) =>
  inRepo(stub, ({ git }) => {
    const bucket = git.bucket;
    (git as { bucket: R2Bucket }).bucket = new Proxy(bucket, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (key !== method) return typeof value === "function" ? value.bind(target) : value;
        return (...args: unknown[]) =>
          around(
            git,
            () => (value as (...a: unknown[]) => ReturnType<R2Bucket[M]>).apply(target, args),
            args,
          );
      },
    });
  });

const queue = (stub: Stub, jobId: JobId) =>
  inRepo(stub, ({ git }) => {
    git.jobs.ensure(jobId, jobId);
  });

/** A repository holding the split fixture (two packs git wrote), both chosen for repack. */
async function splitRepo(policy: Parameters<typeof setPolicy>[1] = {}) {
  const { stub } = await newRepo();
  await setPolicy(stub, { geometricFactor: 1000, ...policy });
  const packIds = await loadFixture(stub, fixtures.split, { allReachable: false });
  return { stub, packIds };
}

const missingBase = () =>
  new PackWriteError("missing-base", `REF_DELTA base ${"ab".repeat(20)} is not in the pack`);

const RESTARTED: SliceResult = { done: false, cursor: null, runAfterMs: 0 };

const damagedRun = (cleanup: () => Promise<void> = async () => {}) => ({
  job: {
    jobId: "repack",
    kind: "repack",
    cursor: null,
    attempts: 0,
    lastAttempt: false,
    claim: 1,
  } as Job,
  pending: null,
  cleanup,
  restart: () => RESTARTED,
});

describe("a maintenance job that finds damaged storage", () => {
  it("repack: a missing delta base ends the job failed at once, with what was missing", async () => {
    const { stub } = await splitRepo();
    await queue(stub, "repack");
    await breakPackReads(stub, missingBase);
    const steps = await slices(stub, "repack", 30);
    // The plan, then the write that finds the missing base.
    expect(steps.map((s) => s.state)).toEqual(["queued", "failed"]);
    const last = steps.at(-1) as Step;
    expect(last.lastError).toMatch(/^storage damaged: .*missing-base: REF_DELTA base (ab)+ is not/);
    expect(last.errors).toEqual([
      expect.objectContaining({ msg: "maintenance stopped: storage is damaged", job: "repack" }),
    ]);
    expect(last.metrics).toContainEqual({
      name: "git.maintenance",
      tags: { job: "repack", what: "damaged" },
      n: 1,
    });
    // Nothing of the run is left leased or half-written.
    const left = await inRepo(stub, ({ git }) =>
      git.context.storage.sql
        .exec<{ n: number }>(
          "SELECT count(*) AS n FROM packs WHERE state IN ('pending', 'indexing')",
        )
        .one(),
    );
    expect(left.n).toBe(0);
  });

  it("repack: a source pack whose bytes were damaged in storage ends the job failed", async () => {
    const { stub, packIds } = await splitRepo();
    await inRepo(stub, async ({ git }) => {
      const key = packObjectKey(git.networkId(), packIds[0] as string, "pack");
      const bytes = new Uint8Array(
        await ((await git.bucket.get(key)) as R2ObjectBody).arrayBuffer(),
      );
      // An entry's compressed data, past the 12-byte header and the first entry's header.
      bytes[40] = (bytes[40] as number) ^ 0xff;
      await git.bucket.put(key, bytes);
    });
    await queue(stub, "repack");
    const steps = await slices(stub, "repack", 30);
    expect(steps.at(-1)?.state).toBe("failed");
    expect(steps.length).toBeLessThanOrEqual(3);
    expect(steps.at(-1)?.lastError).toMatch(/^storage damaged: /);
  });

  it("collection: a missing delta base while writing ends the job failed at once", async () => {
    const { stub } = await gcRepo();
    await moveRef(stub, "refs/heads/side", inject("gcFixtures").side, null);
    await advance(stub, 91 * DAY);
    await queue(stub, "gc");
    let ran = 0;
    let brokenAfter: number | undefined;
    const steps = await slices(stub, "gc", 40, async () => {
      ran++;
      // Once the run has marked and saved its decision to write, every source read finds the damage.
      const phase = (await savedCursor(stub, "gc"))?.phase;
      if (brokenAfter === undefined && (phase === "write-gc" || phase === "write-garbage")) {
        brokenAfter = ran;
        await breakPackReads(stub, missingBase);
      }
    });
    expect(brokenAfter).toBeDefined();
    // The next slice ends it.
    expect(steps).toHaveLength((brokenAfter as number) + 1);
    expect(steps.at(-1)?.state).toBe("failed");
    expect(steps.at(-1)?.lastError).toMatch(
      /^storage damaged: gc write-(gc|garbage), .*missing-base/,
    );
    expect(steps.at(-1)?.errors).toEqual([
      expect.objectContaining({ msg: "maintenance stopped: storage is damaged", job: "gc" }),
    ]);
  });

  it("does not take a delta base that another live pack holds for damage", async () => {
    const { stub } = await splitRepo();
    await queue(stub, "repack");
    const held = fixtures.split.objects[0] as string;
    let failures = 1;
    await breakIndexReads(stub, () =>
      failures-- > 0
        ? new PackWriteError("missing-base", `REF_DELTA base ${held} is not in the pack`)
        : undefined,
    );
    const steps = await slices(stub, "repack", 30);
    expect(steps.find((s) => s.lastError !== null)).toMatchObject({ state: "queued", attempts: 1 });
    expect(steps.at(-1)?.state).toBe("done");
    expect(steps.flatMap((s) => s.errors)).toEqual([]);
  });

  it("does not take an object for missing when a pack holding it goes live during the check", async () => {
    const { stub, packIds } = await splitRepo();
    const [first, second] = packIds as [PackId, PackId];
    const held = await inRepo(stub, async ({ git }) => {
      const only = minus(await objectsOf(git, second), await objectsOf(git, first));
      expect(only.length).toBeGreaterThan(0);
      git.context.storage.sql
        .exec("UPDATE packs SET state = 'superseded' WHERE pack_id = ?", second)
        .toArray();
      return only[0] as string;
    });
    let published = false;
    const damaged = await inRepo(stub, ({ git }) => {
      const bucket = git.bucket;
      (git as { bucket: R2Bucket }).bucket = new Proxy(bucket, {
        get(target, key, receiver) {
          const value = Reflect.get(target, key, receiver);
          if (key !== "get") return typeof value === "function" ? value.bind(target) : value;
          return (name: string, options?: R2GetOptions) => {
            // A push publishes the pack while the check reads the live packs it listed first.
            if (!published && name.endsWith(".idx")) {
              published = true;
              git.context.storage.sql
                .exec("UPDATE packs SET state = 'live' WHERE pack_id = ?", second)
                .toArray();
            }
            return target.get(name, options);
          };
        },
      });
      const error = new PackWriteError("missing-base", `REF_DELTA base ${held} is not in the pack`);
      return damageFound(git, error).finally(() => {
        (git as { bucket: R2Bucket }).bucket = bucket;
      });
    });
    expect(published).toBe(true);
    expect(damaged).toBe(false);
  });

  it("does not stop maintenance when a pack holding the object goes live during the cleanup", async () => {
    const { stub, packIds } = await splitRepo();
    const [first, second] = packIds as [PackId, PackId];
    const outcome = await inRepo(stub, async ({ git }) => {
      const only = minus(await objectsOf(git, second), await objectsOf(git, first));
      const held = only[0] as string;
      const setState = (state: string) =>
        git.context.storage.sql
          .exec("UPDATE packs SET state = ? WHERE pack_id = ?", state, second)
          .toArray();
      setState("superseded");
      const error = new PackWriteError("missing-base", `REF_DELTA base ${held} is not in the pack`);
      const errors: string[] = [];
      const log = createLogger({ test: "maintenance.failures" }, (level, line) => {
        if (level === "error") errors.push(line);
      });
      const site = {
        job: "repack",
        phase: "write",
        packs: [first],
        unchanged: () => true,
      } as const;
      // A push publishes the pack while the run's state is given up.
      const racedProbe = new Set<string>();
      expect(await damageFound(git, error, racedProbe)).toBe(true);
      const raced = await stopOnDamage(
        git,
        log,
        site,
        error,
        racedProbe,
        damagedRun(async () => {
          setState("live");
        }),
      );
      setState("superseded");
      const probe = new Set<string>();
      expect(await damageFound(git, error, probe)).toBe(true);
      const stopped = await stopOnDamage(git, log, site, error, probe, damagedRun());
      // The stop is logged as the queue records it: when its recheck holds.
      const holds = stopped instanceof FinalJobError && stopped.recheck?.holds();
      return {
        raced: raced === RESTARTED,
        stopped: stopped instanceof FinalJobError,
        holds,
        errors: errors.length,
      };
    });
    expect(outcome).toEqual({ raced: true, stopped: true, holds: true, errors: 1 });
  });

  it("does not stop maintenance when the run's packs were replaced during the cleanup", async () => {
    const { stub, packIds } = await splitRepo();
    const outcome = await inRepo(stub, async ({ git }) => {
      const error = new PackWriteError("corrupt-source", "copied entry does not match its CRC32");
      const log = createLogger({ test: "maintenance.failures" }, () => {});
      let replaced = false;
      const site = {
        job: "repack",
        phase: "write",
        packs: packIds,
        unchanged: () => !replaced,
      } as const;
      const raced = await stopOnDamage(
        git,
        log,
        site,
        error,
        new Set(),
        damagedRun(async () => {
          replaced = true;
        }),
      );
      replaced = false;
      const stopped = await stopOnDamage(git, log, site, error, new Set(), damagedRun());
      return { raced: raced === RESTARTED, stopped: stopped instanceof FinalJobError };
    });
    expect(outcome).toEqual({ raced: true, stopped: true });
  });

  it("does not stop maintenance when a source is replaced while the second look reads an index", async () => {
    const { stub, packIds } = await splitRepo();
    let replaced = false;
    let published = false;
    await breakIndexReads(stub, () => {
      if (published && !replaced) replaced = true;
      return undefined;
    });
    const outcome = await inRepo(stub, async ({ git }) => {
      const [first, second] = packIds as [PackId, PackId];
      const setState = (id: PackId, state: string) =>
        git.context.storage.sql
          .exec("UPDATE packs SET state = ? WHERE pack_id = ?", state, id)
          .toArray();
      setState(second, "superseded");
      const error = missingBase();
      const log = createLogger({ test: "maintenance.failures" }, () => {});
      const site = {
        job: "repack",
        phase: "write",
        packs: [first],
        unchanged: () => !replaced,
      } as const;
      const probe = new Set<string>();
      expect(await damageFound(git, error, probe)).toBe(true);
      // A push publishes a pack during the cleanup; a tail merge replaces a source while the
      // second look reads that pack's index.
      const stop = await stopOnDamage(
        git,
        log,
        site,
        error,
        probe,
        damagedRun(async () => {
          setState(second, "live");
          published = true;
        }),
      );
      return { stop: stop === RESTARTED };
    });
    expect(replaced).toBe(true);
    expect(outcome).toEqual({ stop: true });
  });

  it("reads after the cleanup only the indexes of packs that went live since the first check", async () => {
    const { stub } = await splitRepo();
    let reads = 0;
    await breakIndexReads(stub, () => {
      reads++;
      return undefined;
    });
    const outcome = await inRepo(stub, async ({ git }) => {
      const error = missingBase();
      const log = createLogger({ test: "maintenance.failures" }, () => {});
      const site = { job: "repack", phase: "write", packs: [], unchanged: () => true } as const;
      const probe = new Set<string>();
      const confirmed = await damageFound(git, error, probe);
      const first = reads;
      const stopped = await stopOnDamage(git, log, site, error, probe, damagedRun());
      return { confirmed, first, again: reads - first, stopped: stopped instanceof FinalJobError };
    });
    expect(outcome).toEqual({ confirmed: true, first: 2, again: 0, stopped: true });
  });

  it("repack: a source replaced while the damage stop gives up the run starts it again, uncounted", async () => {
    const { stub, packIds } = await splitRepo({ sliceObjects: 2 });
    await queue(stub, "repack");
    // The plan, then a write slice that saves a checkpoint.
    expect((await slices(stub, "repack", 2)).at(-1)?.cursor).toBe(true);
    await inRepo(stub, ({ git }) => {
      const saved = JSON.parse(
        new TextDecoder().decode(git.jobs.get("repack")?.cursor as Uint8Array),
      ) as Record<string, unknown>;
      git.context.storage.sql
        .exec(
          "UPDATE jobs SET cursor = ? WHERE job_id = 'repack'",
          new TextEncoder().encode(JSON.stringify({ ...saved, restarts: 2 })),
        )
        .toArray();
    });
    await breakPackReads(
      stub,
      () => new PackWriteError("corrupt-source", "copied entry does not match its CRC32"),
    );
    let replaced = false;
    await wrapBucket(stub, "delete", async (git, remove) => {
      if (!replaced) {
        replaced = true;
        // A tail merge supersedes a source while the run's scratch objects are deleted.
        git.context.storage.sql
          .exec("UPDATE packs SET state = 'superseded' WHERE pack_id = ?", packIds[1] as string)
          .toArray();
      }
      return remove();
    });
    const step = await slice(stub, "repack");
    expect(replaced).toBe(true);
    expect(step).toMatchObject({
      state: "queued",
      attempts: 0,
      dueInMs: 0,
      lastError: null,
      errors: [],
    });
    expect(step.metrics.filter((m) => m.tags.what === "restarts")).toEqual([
      { name: "git.maintenance", tags: { job: "repack", what: "restarts" }, n: 1 },
    ]);
    // No run to reopen: the next slice plans a new one, its count of failed restarts kept.
    expect(await savedCursor(stub, "repack")).toEqual({ restarts: 2 });
    expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(false);
  });

  it("collection: damage read from packs replaced under the run starts it again, not a stop", async () => {
    const { stub } = await gcRepo();
    await moveRef(stub, "refs/heads/side", inject("gcFixtures").side, null);
    await advance(stub, 91 * DAY);
    await queue(stub, "gc");
    let broken = false;
    let replaced = false;
    const steps = await slices(stub, "gc", 40, async (step) => {
      if (broken || !step.cursor) return;
      broken = true;
      await inRepo(stub, ({ git }) => {
        (git.packStore as { openRange: RepoGitStorage["packStore"]["openRange"] }).openRange =
          () => {
            // As a detach does, while the slice reads: the run's sources are superseded once
            // their objects were copied.
            replaced = true;
            git.context.storage.sql
              .exec("UPDATE packs SET state = 'superseded' WHERE state IN ('live', 'garbage')")
              .toArray();
            return Promise.reject(
              new PackWriteError("corrupt-source", "copied entry does not match its CRC32"),
            );
          };
      });
    });
    expect(replaced).toBe(true);
    const restart = steps.find((s) => s.metrics.some((m) => m.tags.what === "restarts"));
    expect(restart).toMatchObject({ state: "queued", cursor: false, errors: [] });
    expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(false);
  });

  it("gives up the saved run of a job queued before the stop", async () => {
    const { stub } = await splitRepo({ sliceObjects: 2 });
    await queue(stub, "repack");
    // The plan, then a write slice that saves a checkpoint.
    const first = await slices(stub, "repack", 2);
    expect(first.at(-1)?.cursor).toBe(true);
    const scratch = () =>
      inRepo(stub, async ({ git }) => {
        const listed = await git.bucket.list({ prefix: `net/${git.networkId()}/scratch/` });
        return listed.objects.length;
      });
    expect(await scratch()).toBeGreaterThan(0);
    // Another job stopped maintenance meanwhile.
    await inRepo(stub, ({ git }) => {
      const now = git.context.now();
      git.context.storage.sql
        .exec(
          `INSERT INTO jobs (job_id, kind, state, next_run_at, last_error, created_at, updated_at)
           VALUES ('gc', 'gc', 'failed', ?, 'storage damaged: gc mark-all, reading packs x: y', ?, ?)`,
          now,
          now,
          now,
        )
        .toArray();
    });
    expect((await slice(stub, "repack")).state).toBe("done");
    expect(await scratch()).toBe(0);
    expect(
      (await packStates(stub)).filter((p) => p.state === "pending" || p.state === "indexing"),
    ).toEqual([]);
  });

  it.each(["repack", "gc", "reachability"] as const)(
    "%s: gives up a saved run under the network it was written in, after a detach began",
    async (jobId) => {
      const { stub } = await splitRepo({ sliceObjects: 1 });
      const oldNetwork = await inRepo(stub, ({ git }) => git.networkId());
      const scratch = () =>
        inRepo(stub, async ({ git }) => {
          const listed = await git.bucket.list({ prefix: `net/${oldNetwork}/scratch/` });
          return listed.objects.length;
        });
      await queue(stub, jobId);
      // Until the run saved something.
      for (let i = 0; i < 5 && (await scratch()) === 0; i++)
        expect((await slice(stub, jobId)).state).toBe("queued");
      expect(await scratch()).toBeGreaterThan(0);
      // Another maintenance job stopped on damage, and a detach began.
      const stopper = jobId === "gc" ? "repack" : "gc";
      await inRepo(stub, ({ git }) => {
        expect(beginDetach(git, `net_${newUlid()}`)).toEqual({ ok: true });
        const now = git.context.now();
        git.context.storage.sql
          .exec(
            `INSERT INTO jobs (job_id, kind, state, next_run_at, last_error, created_at, updated_at)
             VALUES (?1, ?1, 'failed', ?2, 'storage damaged: x', ?2, ?2)
             ON CONFLICT (job_id) DO UPDATE SET state = 'failed', last_error = excluded.last_error`,
            stopper,
            now,
          )
          .toArray();
      });
      expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(true);
      expect((await slice(stub, jobId)).state).toBe("done");
      expect(await scratch()).toBe(0);
    },
  );

  it.each(["repack", "gc", "reachability"] as const)(
    "%s: a run spanning two detaches leaves no scratch in any network",
    async (jobId) => {
      const { stub } = await splitRepo({ sliceObjects: 1 });
      const networks = [await inRepo(stub, ({ git }) => git.networkId())];
      const scratch = (networkId: string) =>
        inRepo(stub, async ({ git }) => {
          const listed = await git.bucket.list({ prefix: `net/${networkId}/scratch/` });
          return listed.objects.length;
        });
      const detach = () =>
        inRepo(stub, ({ git }) => {
          // The previous detach is over (its job's run is not what this test is about).
          git.context.storage.sql
            .exec("UPDATE jobs SET state = 'done' WHERE kind = 'detach'")
            .toArray();
          git.context.storage.sql.exec("UPDATE detach_intent SET resolved_at = 0").toArray();
          const next = `net_${newUlid()}`;
          expect(beginDetach(git, next)).toEqual({ ok: true });
          return next;
        });
      const saved = () =>
        inRepo(stub, ({ git }) => {
          const { cursor } = git.context.storage.sql
            .exec<{ cursor: ArrayBuffer | null }>("SELECT cursor FROM jobs WHERE job_id = ?", jobId)
            .one();
          return cursor === null ? null : new TextDecoder().decode(cursor);
        });
      await queue(stub, jobId);
      for (let i = 0; i < 5 && (await scratch(networks[0] as string)) === 0; i++)
        expect((await slice(stub, jobId)).state).toBe("queued");
      expect(await scratch(networks[0] as string)).toBeGreaterThan(0);
      // A slice after the first detach began reads where the run saved its place, and saves it again.
      const before = await saved();
      networks.push(await detach());
      const after = await slice(stub, jobId);
      expect([after.state, after.attempts, after.lastError]).toEqual(["queued", 0, null]);
      // The same run went on from its checkpoint: not started again, not left where it was.
      const resumed = await saved();
      const runId = JSON.parse(before as string).runId;
      expect(runId).toEqual(expect.any(String));
      expect(JSON.parse(resumed as string).runId).toBe(runId);
      expect(resumed).not.toBe(before);
      expect(await scratch(networks[1] as string)).toBe(0);
      // A second detach, then another job stops maintenance: the run is given up.
      networks.push(await detach());
      await inRepo(stub, ({ git }) => {
        const now = git.context.now();
        git.context.storage.sql
          .exec(
            `INSERT INTO jobs (job_id, kind, state, next_run_at, last_error, created_at, updated_at)
             VALUES (?1, ?1, 'failed', ?2, 'storage damaged: x', ?2, ?2)
             ON CONFLICT (job_id) DO UPDATE SET state = 'failed', last_error = excluded.last_error`,
            jobId === "gc" ? "repack" : "gc",
            now,
          )
          .toArray();
      });
      expect((await slice(stub, jobId)).state).toBe("done");
      for (const networkId of networks) expect(await scratch(networkId)).toBe(0);
    },
  );

  it("collection: a ref naming an object no pack holds ends the job failed, not done", async () => {
    const { stub } = await gcRepo();
    const missing = "de".repeat(20);
    await moveRef(stub, "refs/heads/lost", null, missing);
    await queue(stub, "gc");
    const steps = await slices(stub, "gc", 40);
    expect(steps.at(-1)?.state).toBe("failed");
    expect(steps.length).toBeLessThanOrEqual(2);
    expect(steps.at(-1)?.lastError).toContain(`missing object ${missing}`);
    expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(true);
  });

  it("reachability: a missing delta base ends the job failed at once", async () => {
    const { stub } = await splitRepo({ sliceObjects: 1 });
    await queue(stub, "reachability");
    let broken = false;
    const steps = await slices(stub, "reachability", 40, async (step) => {
      // From a saved mark: the case that started the run again after two failures.
      if (!broken && step.cursor) {
        broken = true;
        await breakPackReads(
          stub,
          () => new PackError("missing-base", `delta base ${"cd".repeat(20)} is not in the view`),
        );
      }
    });
    expect(broken).toBe(true);
    expect(steps.at(-1)?.state).toBe("failed");
    expect(steps.length).toBeLessThanOrEqual(3);
    expect(steps.at(-1)?.lastError).toMatch(/^storage damaged: .*missing-base/);
  });

  it("stops repack, collection and the reachability check until the stop is cleared", async () => {
    const { stub } = await splitRepo();
    await queue(stub, "repack");
    await breakPackReads(stub, missingBase);
    expect((await slices(stub, "repack", 30)).at(-1)?.state).toBe("failed");
    // The fixture's commit queued the reachability check before the stop: start without it.
    await inRepo(stub, ({ git }) => {
      git.context.storage.sql.exec("DELETE FROM jobs WHERE job_id = 'reachability'").toArray();
    });
    const after = await inRepo(stub, ({ git }) => {
      const policy = testPolicy({ reachabilityDelayMs: 0, repackDelayMs: 0, gcDelayMs: 0 });
      scheduleAfterCommit(git, policy, true);
      scheduleGc(git, git.context.now());
      return {
        stopped: maintenanceStopped(git),
        repack: git.jobs.get("repack")?.state,
        gc: git.jobs.get("gc")?.state,
        reachability: git.jobs.get("reachability")?.state ?? "none",
        retire: git.jobs.get("retire-packs")?.state,
      };
    });
    expect(after).toMatchObject({
      stopped: true,
      repack: "failed",
      gc: undefined,
      reachability: "none",
      // Retiring packs is not maintenance of their contents: it goes on.
      retire: "queued",
    });
    // A job queued before the stop ends without reading anything.
    await queue(stub, "reachability");
    const stopped = await slice(stub, "reachability");
    expect(stopped.state).toBe("done");
    expect(stopped.metrics.filter((m) => m.name.startsWith("r2."))).toEqual([]);
    expect((await packStates(stub)).filter((p) => p.all_reachable === 1)).toEqual([]);
    const cleared = await inRepo(stub, ({ git }) => {
      git.jobs.restart("repack", "repack");
      return { stopped: maintenanceStopped(git), repack: git.jobs.get("repack")?.state };
    });
    expect(cleared).toEqual({ stopped: false, repack: "queued" });
  });
});

describe("a damage stop and what changes before it is recorded", () => {
  /** The repository's only live pack is the first of the split fixture; `held` is in the second alone. */
  async function secondSuperseded() {
    const { stub, packIds } = await splitRepo();
    const [first, second] = packIds as [PackId, PackId];
    const held = await inRepo(stub, async ({ git }) => {
      const only = minus(await objectsOf(git, second), await objectsOf(git, first));
      expect(only.length).toBeGreaterThan(0);
      git.context.storage.sql
        .exec("UPDATE packs SET state = 'superseded' WHERE pack_id = ?", second)
        .toArray();
      return only[0] as string;
    });
    return { stub, first, second, held };
  }

  it("reachability: a pack holding the object that goes live after the last look, before the stop is recorded, starts the run again", async () => {
    const { stub, second, held } = await secondSuperseded();
    await queue(stub, "reachability");
    await breakPackReads(
      stub,
      () => new PackError("missing-base", `delta base ${held} is not in the view`),
    );
    let thrown: unknown;
    // A push publishes the pack once the slice has given its verdict, before the queue records it.
    const step = await slice(stub, "reachability", (git, handler) => ({
      ...handler,
      runSlice: (job) =>
        handler.runSlice(job).catch((error: unknown) => {
          thrown = error;
          git.context.storage.sql
            .exec("UPDATE packs SET state = 'live' WHERE pack_id = ?", second)
            .toArray();
          throw error;
        }),
    }));
    expect(thrown).toBeInstanceOf(FinalJobError);
    expect((thrown as Error).message).toMatch(/^storage damaged: /);
    expect(step).toMatchObject({ state: "queued", attempts: 0, dueInMs: 0, lastError: null });
    expect(step.errors).toEqual([]);
    expect(step.metrics.filter((m) => m.tags.what === "damaged")).toEqual([]);
    expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(false);
  });

  it("reachability: a source replaced while its first slice reads starts the run again uncounted, its scratch deleted", async () => {
    const { stub } = await splitRepo();
    await queue(stub, "reachability");
    await inRepo(stub, ({ git }) => {
      (git.packStore as { openRange: RepoGitStorage["packStore"]["openRange"] }).openRange = () => {
        // As a detach does, while the slice reads.
        git.context.storage.sql
          .exec("UPDATE packs SET state = 'superseded' WHERE state IN ('live', 'garbage')")
          .toArray();
        return Promise.reject(
          new PackWriteError("corrupt-source", "copied entry does not match its CRC32"),
        );
      };
    });
    const step = await slice(stub, "reachability");
    expect(step).toMatchObject({ state: "queued", attempts: 0, lastError: null });
    expect(step.errors).toEqual([]);
    expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(false);
  });

  it("reachability: the stop is recorded when nothing changed after the last look", async () => {
    const { stub, held } = await secondSuperseded();
    await queue(stub, "reachability");
    await breakPackReads(
      stub,
      () => new PackError("missing-base", `delta base ${held} is not in the view`),
    );
    const step = await slice(stub, "reachability");
    expect(step).toMatchObject({
      state: "failed",
      lastError: expect.stringMatching(/^storage damaged: reachability mark/),
    });
    expect(step.errors).toEqual([
      expect.objectContaining({
        msg: "maintenance stopped: storage is damaged",
        job: "reachability",
        stop: expect.any(Number),
      }),
    ]);
    // The first slice's run names its sources, though it saved none yet.
    expect(step.lastError).toMatch(/reading packs [0-9A-Z]{26}/);
    expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(true);
  });

  it("repack: a corrupt entry in a source still live stops it, though another source was replaced", async () => {
    const { stub, packIds } = await splitRepo();
    const [first, second] = packIds as [PackId, PackId];
    await queue(stub, "repack");
    expect((await slice(stub, "repack")).cursor).toBe(true);
    await inRepo(stub, ({ git }) => {
      (git.packStore as { openRange: RepoGitStorage["packStore"]["openRange"] }).openRange = () => {
        // A tail merge supersedes the other source while the slice reads.
        git.context.storage.sql
          .exec("UPDATE packs SET state = 'superseded' WHERE pack_id = ?", second)
          .toArray();
        return Promise.reject(
          new PackWriteError("corrupt-source", "copied entry does not match its CRC32", first),
        );
      };
    });
    const step = await slice(stub, "repack");
    expect(step).toMatchObject({ state: "failed" });
    expect(step.lastError).toMatch(/^storage damaged: repack write, .*corrupt-source/);
    expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(true);
  });

  it("repack: a corrupt entry in a source replaced meanwhile starts the run again, uncounted", async () => {
    const { stub, packIds } = await splitRepo();
    const [first] = packIds as [PackId, PackId];
    await queue(stub, "repack");
    expect((await slice(stub, "repack")).cursor).toBe(true);
    await inRepo(stub, ({ git }) => {
      (git.packStore as { openRange: RepoGitStorage["packStore"]["openRange"] }).openRange = () => {
        git.context.storage.sql
          .exec("UPDATE packs SET state = 'superseded' WHERE pack_id = ?", first)
          .toArray();
        return Promise.reject(
          new PackWriteError("corrupt-source", "copied entry does not match its CRC32", first),
        );
      };
    });
    const step = await slice(stub, "repack");
    expect(step).toMatchObject({ state: "queued", attempts: 0, lastError: null, errors: [] });
    expect(step.metrics.filter((m) => m.tags.what === "restarts")).toHaveLength(1);
    expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(false);
  });

  it("collection: damage read in a run's first slice from packs replaced under it starts it again, not a stop", async () => {
    const { stub } = await gcRepo();
    await moveRef(stub, "refs/heads/side", inject("gcFixtures").side, null);
    await advance(stub, 91 * DAY);
    await queue(stub, "gc");
    await inRepo(stub, ({ git }) => {
      (git.packStore as { openRange: RepoGitStorage["packStore"]["openRange"] }).openRange = () => {
        // As a detach does, while the snapshot's slice marks.
        git.context.storage.sql
          .exec("UPDATE packs SET state = 'superseded' WHERE state IN ('live', 'garbage')")
          .toArray();
        return Promise.reject(
          new PackWriteError("corrupt-source", "copied entry does not match its CRC32"),
        );
      };
    });
    const step = await slice(stub, "gc");
    expect(step).toMatchObject({ state: "queued", attempts: 0, lastError: null, errors: [] });
    expect(step.metrics.filter((m) => m.tags.what === "restarts")).toHaveLength(1);
    expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(false);
    const scratch = await inRepo(
      stub,
      async ({ git }) =>
        (await git.bucket.list({ prefix: `net/${git.networkId()}/scratch/` })).objects.length,
    );
    expect(scratch).toBe(0);
  });
});

describe("a run given up whose cleanup fails", () => {
  const atLastRestart = (stub: Stub, jobId: JobId) =>
    inRepo(stub, ({ git }) => {
      const saved = JSON.parse(
        new TextDecoder().decode(git.jobs.get(jobId)?.cursor as Uint8Array),
      ) as Record<string, unknown>;
      git.context.storage.sql
        .exec(
          "UPDATE jobs SET cursor = ? WHERE job_id = ?",
          new TextEncoder().encode(JSON.stringify({ ...saved, restarts: 3 })),
          jobId,
        )
        .toArray();
    });

  /** The first delete of scratch objects is made, then reported failed (its answer lost). */
  const firstDeleteFails = (stub: Stub) => {
    let failed = false;
    return wrapBucket(stub, "delete", async (_git, remove, args) => {
      await remove();
      if (failed || !JSON.stringify(args).includes("/scratch/")) return;
      failed = true;
      throw new Error("R2 delete failed: 500 Internal Error");
    });
  };

  const scratchLeft = (stub: Stub) =>
    inRepo(stub, async ({ git }) =>
      (await git.bucket.list({ prefix: `net/${git.networkId()}/scratch/` })).objects.map(
        (o) => o.key,
      ),
    );

  it("collection: a source replaced at its last restart finishes the cleanup before the run is read, then starts again uncounted", async () => {
    const { stub } = await gcRepo();
    await moveRef(stub, "refs/heads/side", inject("gcFixtures").side, null);
    await advance(stub, 91 * DAY);
    await queue(stub, "gc");
    // Up to the write: the run's marks (`bits` among them) are saved.
    let phase: unknown;
    for (let i = 0; i < 40 && phase !== "write-gc" && phase !== "write-garbage"; i++) {
      expect((await slice(stub, "gc")).state).toBe("queued");
      phase = (await savedCursor(stub, "gc"))?.phase;
    }
    expect(["write-gc", "write-garbage"]).toContain(phase);
    expect((await scratchLeft(stub)).some((k) => k.endsWith("/bits"))).toBe(true);
    await atLastRestart(stub, "gc");
    await inRepo(stub, ({ git }) => {
      (git.packStore as { openRange: RepoGitStorage["packStore"]["openRange"] }).openRange = () => {
        // As a detach does, while the slice reads.
        git.context.storage.sql
          .exec("UPDATE packs SET state = 'superseded' WHERE state IN ('live', 'garbage')")
          .toArray();
        return Promise.reject(
          new PackWriteError("corrupt-source", "copied entry does not match its CRC32"),
        );
      };
    });
    await firstDeleteFails(stub);
    const failed = await slice(stub, "gc");
    expect(failed).toMatchObject({ state: "queued", attempts: 1 });
    expect(failed.lastError).toMatch(/R2 delete failed/);
    expect(await savedCursor(stub, "gc")).toMatchObject({ cleanupPending: true, restarts: 3 });
    // The retry reads nothing of the run (its `bits` are gone): it finishes the cleanup.
    const cleaned = await slice(stub, "gc");
    expect(cleaned).toMatchObject({ state: "queued", dueInMs: 0, lastError: null });
    expect(await savedCursor(stub, "gc")).toEqual({ restarts: 3 });
    expect(await scratchLeft(stub)).toEqual([]);
    const rest = await slices(stub, "gc", 40);
    expect(rest.at(-1)?.state).toBe("done");
    expect(rest.map((s) => s.lastError).filter((e) => e !== null)).toEqual([]);
    expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(false);
  });

  it("repack: a source replaced at its last restart finishes the cleanup first, then starts again uncounted", async () => {
    const { stub, packIds } = await splitRepo({ sliceObjects: 2 });
    await queue(stub, "repack");
    // The plan, then a write slice that saves a checkpoint.
    expect((await slices(stub, "repack", 2)).at(-1)?.cursor).toBe(true);
    expect((await scratchLeft(stub)).length).toBeGreaterThan(0);
    await atLastRestart(stub, "repack");
    await inRepo(stub, ({ git }) => {
      (git.packStore as { openRange: RepoGitStorage["packStore"]["openRange"] }).openRange = () => {
        git.context.storage.sql
          .exec("UPDATE packs SET state = 'superseded' WHERE pack_id = ?", packIds[1] as string)
          .toArray();
        return Promise.reject(
          new PackWriteError("corrupt-source", "copied entry does not match its CRC32"),
        );
      };
    });
    await firstDeleteFails(stub);
    const failed = await slice(stub, "repack");
    expect(failed).toMatchObject({ state: "queued", attempts: 1 });
    expect(failed.lastError).toMatch(/R2 delete failed/);
    expect(await savedCursor(stub, "repack")).toMatchObject({
      cleanupPending: true,
      restarts: 3,
    });
    const cleaned = await slice(stub, "repack");
    expect(cleaned).toMatchObject({ state: "queued", dueInMs: 0, lastError: null });
    expect(await savedCursor(stub, "repack")).toEqual({ restarts: 3 });
    expect(await scratchLeft(stub)).toEqual([]);
    expect(
      (await packStates(stub)).filter((p) => p.state === "pending" || p.state === "indexing"),
    ).toEqual([]);
    expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(false);
  });

  it("repack: damage confirmed while the cleanup fails still stops it, the cleanup left for the clear", async () => {
    const { stub } = await splitRepo({ sliceObjects: 2 });
    await queue(stub, "repack");
    expect((await slices(stub, "repack", 2)).at(-1)?.cursor).toBe(true);
    await breakPackReads(stub, missingBase);
    await wrapBucket(stub, "delete", async () => {
      throw new Error("R2 delete failed: 500 Internal Error");
    });
    const step = await slice(stub, "repack");
    expect(step.state).toBe("failed");
    expect(step.lastError).toMatch(/^storage damaged: /);
    expect(await savedCursor(stub, "repack")).toMatchObject({ v: 1, cleanupPending: true });
  });

  it("reachability: a source replaced while a saved run reads finishes the cleanup before marking again", async () => {
    const { stub } = await splitRepo({ sliceObjects: 1 });
    await queue(stub, "reachability");
    expect(await slice(stub, "reachability")).toMatchObject({ state: "queued", cursor: true });
    const runId = (await savedCursor(stub, "reachability"))?.runId as string;
    expect((await scratchLeft(stub)).some((k) => k.includes(runId))).toBe(true);
    await inRepo(stub, ({ git }) => {
      (git.packStore as { openRange: RepoGitStorage["packStore"]["openRange"] }).openRange = () => {
        git.context.storage.sql
          .exec("UPDATE packs SET state = 'superseded' WHERE state IN ('live', 'garbage')")
          .toArray();
        return Promise.reject(
          new PackWriteError("corrupt-source", "copied entry does not match its CRC32"),
        );
      };
    });
    await firstDeleteFails(stub);
    expect(await slice(stub, "reachability")).toMatchObject({ state: "queued", attempts: 1 });
    expect(await savedCursor(stub, "reachability")).toMatchObject({ runId, cleanupPending: true });
    await inRepo(stub, ({ git }) => {
      delete (git.packStore as { openRange?: unknown }).openRange;
    });
    expect(await slice(stub, "reachability")).toMatchObject({ state: "queued" });
    expect((await scratchLeft(stub)).filter((k) => k.includes(runId))).toEqual([]);
    expect((await savedCursor(stub, "reachability"))?.runId).not.toBe(runId);
  });

  it("a job queued before the stop whose run fails to be given up finishes that cleanup once the stop is cleared", async () => {
    const { stub } = await splitRepo({ sliceObjects: 2 });
    await queue(stub, "repack");
    expect((await slices(stub, "repack", 2)).at(-1)?.cursor).toBe(true);
    await inRepo(stub, ({ git }) => {
      const now = git.context.now();
      git.context.storage.sql
        .exec(
          `INSERT INTO jobs (job_id, kind, state, next_run_at, last_error, created_at, updated_at)
           VALUES ('gc', 'gc', 'failed', ?, 'storage damaged: gc mark-all, reading packs x: y', ?, ?)`,
          now,
          now,
          now,
        )
        .toArray();
    });
    await firstDeleteFails(stub);
    expect(await slice(stub, "repack")).toMatchObject({ state: "queued", attempts: 1 });
    expect(await savedCursor(stub, "repack")).toMatchObject({ v: 1, cleanupPending: true });
    const stop = await inRepo(stub, ({ git }) => maintenanceStops(git)[0]?.stop as number);
    expect(await inRepo(stub, ({ git }) => clearMaintenanceStop(git, "gc", stop))).toBe("cleared");
    const cleaned = await slice(stub, "repack");
    expect(cleaned).toMatchObject({ state: "queued", lastError: null });
    expect(await savedCursor(stub, "repack")).toBeNull();
    expect(await scratchLeft(stub)).toEqual([]);
  });
});

describe("a maintenance job that fails for other reasons", () => {
  it("retries a failed read with backoff and completes", async () => {
    const { stub } = await splitRepo();
    await queue(stub, "repack");
    let failures = 1;
    await breakIndexReads(stub, () =>
      failures-- > 0 ? new Error("R2 get failed: 503 Service Unavailable") : undefined,
    );
    const steps = await slices(stub, "repack", 30);
    const failed = steps.find((s) => s.lastError !== null);
    expect(failed).toMatchObject({ state: "queued", attempts: 1, cursor: true });
    expect(failed?.dueInMs).toBeGreaterThan(0);
    expect(steps.at(-1)?.state).toBe("done");
    expect((await packStates(stub)).filter((p) => p.state === "live")).toHaveLength(1);
  });

  it("starts the run again once after its checkpoint was lost, after a delay, and completes", async () => {
    const { stub } = await splitRepo({ sliceObjects: 2 });
    await queue(stub, "repack");
    let lost = false;
    const steps = await slices(stub, "repack", 200, async (step) => {
      if (lost || !step.cursor || step.lastError !== null) return;
      const deleted = await inRepo(stub, async ({ git }) => {
        const listed = await git.bucket.list({ prefix: `net/${git.networkId()}/scratch/` });
        const keys = listed.objects.map((o) => o.key).filter((k) => /\/rw-[^/]+$/.test(k));
        if (keys.length > 0) await git.bucket.delete(keys);
        return keys.length;
      });
      lost = deleted > 0;
    });
    expect(lost).toBe(true);
    const restarts = steps.filter((s) =>
      s.metrics.some((m) => m.tags.job === "repack" && m.tags.what === "restarts"),
    );
    expect(restarts).toHaveLength(1);
    // The run starts again after a delay, not at once, from a cursor holding only its restart count.
    expect(restarts[0]?.dueInMs).toBeGreaterThan(0);
    expect(restarts[0]).toMatchObject({ state: "queued", attempts: 3, cursor: true });
    expect(steps.at(-1)?.state).toBe("done");
    expect((await packStates(stub)).filter((p) => p.state === "live")).toHaveLength(1);
  });

  it("reachability: starts again after its mark checkpoint was lost, holding no memory", async () => {
    const { stub } = await splitRepo({ sliceObjects: 1 });
    await queue(stub, "reachability");
    let lost = false;
    const steps = await slices(stub, "reachability", 200, async (step) => {
      if (lost || !step.cursor || step.lastError !== null) return;
      lost = await inRepo(stub, async ({ git }) => {
        const listed = await git.bucket.list({ prefix: `net/${git.networkId()}/scratch/` });
        const keys = listed.objects.map((o) => o.key).filter((k) => /\/reach-[^/]+$/.test(k));
        if (keys.length > 0) await git.bucket.delete(keys);
        return keys.length > 0;
      });
    });
    expect(lost).toBe(true);
    // Two failed attempts, then the restart: a third, after a delay.
    const restart = steps.find((s) => s.attempts === 3);
    expect(restart?.dueInMs).toBeGreaterThan(0);
    expect(steps.at(-1)?.state).toBe("done");
    expect(await inRepo(stub, ({ git }) => git.memory.stats().reservedBytes)).toBe(0);
  });

  it("does not start the run again forever: a failure every time spends the job's attempts", async () => {
    const { stub } = await splitRepo();
    await queue(stub, "repack");
    await breakIndexReads(stub, () => new Error("R2 get failed: 500 Internal Error"));
    const steps = await slices(stub, "repack", 60);
    expect(steps.at(-1)?.state).toBe("failed");
    // Each attempt after the plan fails; the attempts are the job policy's 10, plus the plans.
    expect(steps.length).toBeLessThanOrEqual(20);
    expect(steps.at(-1)?.lastError).not.toMatch(/^storage damaged/);
    // Every failure, a start-again included, waits before the next slice.
    for (const step of steps.filter((s) => s.lastError !== null && s.state === "queued"))
      expect(step.dueInMs).toBeGreaterThan(0);
    // Spent attempts are not damage: the next commit schedules the job again.
    expect(
      await inRepo(stub, ({ git }) => {
        scheduleAfterCommit(git, testPolicy({ repackDelayMs: 0 }), false);
        return { stopped: maintenanceStopped(git), repack: git.jobs.get("repack")?.state };
      }),
    ).toEqual({ stopped: false, repack: "queued" });
  });
});

describe("a run that fails again after each restart", () => {
  it.each([
    ["repack", /\/rw-[^/]+$/],
    ["gc", /\/(mark|rw)-[^/]+$/],
    ["reachability", /\/reach-[^/]+$/],
  ] as const)(
    "%s: fails for good after 3 restarts, though each run made progress first",
    async (jobId, checkpoint) => {
      const { stub } = await splitRepo({ sliceObjects: 1 });
      await queue(stub, jobId);
      let losses = 0;
      // Every checkpoint is lost (an R2 fault that recurs): each run moves on, then fails twice.
      const steps = await slices(stub, jobId, 300, async (step) => {
        if (step.lastError !== null) return;
        losses += await inRepo(stub, async ({ git }) => {
          const listed = await git.bucket.list({ prefix: `net/${git.networkId()}/scratch/` });
          const keys = listed.objects.map((o) => o.key).filter((k) => checkpoint.test(k));
          if (keys.length > 0) await git.bucket.delete(keys);
          return keys.length > 0 ? 1 : 0;
        });
      });
      const last = steps.at(-1);
      expect(last?.state).toBe("failed");
      expect(last?.lastError).toMatch(/gave up: the run failed again after 3 restarts \(/);
      expect(last?.lastError).not.toMatch(/^storage damaged/);
      // One lost checkpoint per run: the first and its 3 restarts, each after progress.
      expect(losses).toBe(4);
      // Restarts count, not the job's attempts, ended it.
      expect(Math.max(...steps.map((s) => s.attempts))).toBeLessThan(
        DEFAULT_JOB_POLICY.maxAttempts,
      );
      expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(false);
      const scratch = await inRepo(stub, async ({ git }) =>
        (await git.bucket.list({ prefix: `net/${git.networkId()}/scratch/` })).objects.map(
          (o) => o.key,
        ),
      );
      expect(scratch).toEqual([]);
    },
  );
});

/** A collection whose next slice is a swap that only condemns garbage past its time to live. */
async function condemnOnlySwap() {
  const { stub } = await gcRepo();
  await moveRef(stub, "refs/heads/side", inject("gcFixtures").side, null);
  await advance(stub, 91 * DAY);
  expect(["done", "scheduled"]).toContain((await runJob(stub, "gc")).state);
  const garbage = await inRepo(stub, ({ git }) => inState(git, "garbage"));
  expect(garbage.length).toBeGreaterThan(0);
  await advance(stub, 2 * DAY);
  await queue(stub, "gc");
  expect(await slice(stub, "gc")).toMatchObject({ state: "queued", cursor: true });
  const saved = await savedCursor(stub, "gc");
  expect(saved).toMatchObject({ phase: "swap" });
  expect(saved?.gcOutput ?? saved?.garbageOutput).toBeUndefined();
  return { stub, saved, garbage };
}

describe("a run at its last restart whose cleanup fails", () => {
  it.each([
    ["repack", /\/rw-[^/]+$/],
    ["gc", /\/(mark|rw)-[^/]+$/],
    ["reachability", /\/reach-[^/]+$/],
  ] as const)(
    "%s: still fails for good with the cap, naming the cleanup",
    async (jobId, checkpoint) => {
      const { stub } = await splitRepo({ sliceObjects: 1 });
      await queue(stub, jobId);
      let losses = 0;
      const steps = await slices(stub, jobId, 300, async (step) => {
        if (step.lastError !== null || losses === 4) return;
        losses += await inRepo(stub, async ({ git }) => {
          const listed = await git.bucket.list({ prefix: `net/${git.networkId()}/scratch/` });
          const keys = listed.objects.map((o) => o.key).filter((k) => checkpoint.test(k));
          if (keys.length > 0) await git.bucket.delete(keys);
          return keys.length > 0 ? 1 : 0;
        });
        // The last run's checkpoint is lost: from here listing the scratch objects to delete fails.
        if (losses === 4)
          await wrapBucket(stub, "list", async () => {
            throw new Error("R2 list failed: 500 Internal Error");
          });
      });
      expect(losses).toBe(4);
      const last = steps.at(-1);
      expect(last?.state).toBe("failed");
      expect(last?.lastError).toMatch(
        /gave up: the run failed again after 3 restarts \(.*\); giving up its state failed too: R2 list failed/,
      );
      expect(Math.max(...steps.map((s) => s.attempts))).toBeLessThan(
        DEFAULT_JOB_POLICY.maxAttempts,
      );
    },
  );

  it("reachability: starts again uncounted when the flags were cleared during the cleanup", async () => {
    const { stub } = await splitRepo({ sliceObjects: 1 });
    await queue(stub, "reachability");
    let losses = 0;
    let cleared = false;
    let replan: { step: Step; cursor: Record<string, unknown> | null } | undefined;
    const steps = await slices(stub, "reachability", 300, async (step) => {
      if (cleared && !replan) replan = { step, cursor: await savedCursor(stub, "reachability") };
      if (step.lastError !== null || losses === 4) return;
      losses += await inRepo(stub, async ({ git }) => {
        const listed = await git.bucket.list({ prefix: `net/${git.networkId()}/scratch/` });
        const keys = listed.objects.map((o) => o.key).filter((k) => /\/reach-[^/]+$/.test(k));
        if (keys.length > 0) await git.bucket.delete(keys);
        return keys.length > 0 ? 1 : 0;
      });
      // At the last restart, a ref is deleted (a non-fast-forward update) while the cleanup runs.
      if (losses === 4)
        await wrapBucket(stub, "list", async (git, list) => {
          const listed = await list();
          if (cleared) return listed;
          cleared = true;
          const [name, oid] = [...git.refStore.readRefsSync().refs.entries()][0] as [string, Oid];
          const result = git.refStore.commitSync({
            addPacks: [],
            removePacks: [],
            refUpdates: [{ name, oldOid: oid, newOid: null }],
            expectedVersion: git.refStore.state().version,
          });
          expect(result.ok).toBe(true);
          return listed;
        });
    });
    expect(cleared).toBe(true);
    // A new run at once, its count of failed restarts kept, not charged a failed attempt.
    expect(replan?.cursor).toMatchObject({ restarts: 3, seq: 0 });
    expect(replan?.step).toMatchObject({ state: "queued", attempts: 2, dueInMs: 0 });
    expect(steps.map((s) => s.lastError).filter((e) => e?.includes("gave up"))).toEqual([]);
    expect(steps.at(-1)?.state).toBe("done");
  });

  it("collection: a swap that wrote no pack and committed is not restarted after its slice failed", async () => {
    const { stub, saved, garbage } = await condemnOnlySwap();
    // At its last restart; the swap's slice fails after it committed and deleted its scratch.
    await inRepo(stub, ({ git }) => {
      git.context.storage.sql
        .exec(
          "UPDATE jobs SET cursor = ? WHERE job_id = 'gc'",
          new TextEncoder().encode(JSON.stringify({ ...saved, restarts: 3 })),
        )
        .toArray();
    });
    let failed = false;
    await wrapBucket(stub, "delete", async (_git, remove) => {
      await remove();
      if (failed) return;
      failed = true;
      throw new Error("R2 delete failed: 500 Internal Error");
    });
    const steps: Step[] = [];
    for (let i = 0; i < 10; i++) {
      const step = await slice(stub, "gc");
      steps.push(step);
      if (step.state !== "queued" || (!step.cursor && step.dueInMs > 0)) break;
    }
    expect(failed).toBe(true);
    expect(steps[0]).toMatchObject({ state: "queued", attempts: 1 });
    // The first retry ends the run.
    expect(steps).toHaveLength(2);
    expect(steps[1]).toMatchObject({ state: "queued", cursor: false, attempts: 0 });
    expect(steps.map((s) => s.lastError).filter((e) => e?.includes("gave up"))).toEqual([]);
    expect(await inRepo(stub, ({ git }) => inState(git, "condemned"))).toEqual(garbage);
  });

  it("collection: a swap whose job was taken over writes nothing", async () => {
    const { stub, garbage } = await condemnOnlySwap();
    await inRepo(stub, (repo) => {
      repo.gcHooks = {
        afterCatchUp: () => {
          repo.git.context.storage.sql
            .exec("UPDATE jobs SET claim = claim + 1 WHERE job_id = 'gc'")
            .toArray();
        },
      };
    });
    await slice(stub, "gc");
    await inRepo(stub, (repo) => {
      repo.gcHooks = {};
    });
    expect(await inRepo(stub, ({ git }) => inState(git, "garbage"))).toEqual(garbage);
    expect(await inRepo(stub, ({ git }) => inState(git, "condemned"))).toEqual([]);
    expect((await savedCursor(stub, "gc"))?.swapped).toBeUndefined();
  });
});

/** The job's saved cursor, decoded (null without one). */
const savedCursor = (stub: Stub, jobId: JobId) =>
  inRepo(stub, ({ git }) => {
    const cursor = git.jobs.get(jobId)?.cursor;
    return cursor
      ? (JSON.parse(new TextDecoder().decode(cursor)) as Record<string, unknown>)
      : null;
  });

/** Saves the job's cursor as `change` makes it, without the network it began in: as the previous release saved it. */
const savedByPreviousRelease = (stub: Stub, jobId: JobId, change: Record<string, unknown> = {}) =>
  inRepo(stub, ({ git }) => {
    const cursor = JSON.parse(
      new TextDecoder().decode(git.jobs.get(jobId)?.cursor as Uint8Array),
    ) as Record<string, unknown>;
    delete cursor.networkId;
    git.context.storage.sql
      .exec(
        "UPDATE jobs SET cursor = ? WHERE job_id = ?",
        new TextEncoder().encode(JSON.stringify({ ...cursor, ...change })),
        jobId,
      )
      .toArray();
  });

describe("a run the previous release saved", () => {
  it.each(["repack", "gc", "reachability"] as const)(
    "%s: is started again from nothing, not resumed, and completes",
    async (jobId) => {
      const { stub } = await splitRepo({ sliceObjects: 1 });
      await queue(stub, jobId);
      for (let i = 0; i < 5 && (await savedCursor(stub, jobId)) === null; i++)
        expect((await slice(stub, jobId)).state).toBe("queued");
      expect((await savedCursor(stub, jobId))?.networkId).toEqual(expect.any(String));
      await savedByPreviousRelease(stub, jobId);
      const restart = await slice(stub, jobId);
      // At once and not as a failed attempt: nothing failed.
      expect(restart).toMatchObject({ state: "queued", cursor: false, attempts: 0, dueInMs: 0 });
      await setPolicy(stub, { geometricFactor: 1000 });
      expect((await slices(stub, jobId, 60)).at(-1)?.state).toBe("done");
      expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(false);
    },
  );

  it("collection: a mark holding a reflog id no pack holds starts again, not a stop", async () => {
    const { stub } = await gcRepo();
    await moveRef(stub, "refs/heads/side", inject("gcFixtures").side, null);
    await setPolicy(stub, { sliceObjects: 1 });
    await queue(stub, "gc");
    expect(await slice(stub, "gc")).toMatchObject({ state: "queued", cursor: true });
    const saved = (await savedCursor(stub, "gc")) as {
      runId: string;
      sources: { id: PackId }[];
    };
    expect(saved).toMatchObject({ phase: "mark-refs", seq: 1 });
    // The previous release pushed every reflog id unfiltered: a mark-all checkpoint may hold one
    // for an object lost before.
    const gone = "e".repeat(40);
    await inRepo(stub, async (repo) => {
      const { git } = repo;
      const session = await MarkSession.open(
        {
          git,
          policy: repo.maintenance,
          run: scratchRun(git, saved),
          counter: { calls: 0 },
          deadline: git.context.now() + 60_000,
        },
        saved.sources.map((s) => s.id),
        { outside: "error", from: markName("mark", 1) },
      );
      try {
        session.mark.push([oidFromHex(gone)]);
        await session.save(markName("mark", 1));
      } finally {
        session.release();
      }
    });
    await savedByPreviousRelease(stub, "gc", { phase: "mark-all" });
    await setPolicy(stub);
    // Until the run is over: the job is then done, or due later for the next run.
    const steps: Step[] = [];
    for (let i = 0; i < 40; i++) {
      const step = await slice(stub, "gc");
      steps.push(step);
      if (step.state !== "queued" || (!step.cursor && step.dueInMs > 0)) break;
    }
    expect(steps.map((s) => s.lastError).filter((e) => e !== null)).toEqual([]);
    expect(steps.at(-1)?.state).not.toBe("failed");
    expect(steps.length).toBeLessThan(40);
    expect(steps.flatMap((s) => s.errors)).toEqual([]);
    expect(await inRepo(stub, ({ git }) => maintenanceStopped(git))).toBe(false);
  });
});

describe("a collection's snapshot while a detach begins", () => {
  /** Begins a detach right after the snapshot's first scratch write; answers the network the run began in. */
  const detachDuringFirstWrite = (stub: Stub) =>
    inRepo(stub, ({ git }) => {
      const begunIn = git.networkId();
      const movedTo = `net_${newUlid()}`;
      const bucket = git.bucket;
      let detached = false;
      (git as { bucket: R2Bucket }).bucket = new Proxy(bucket, {
        get(target, key, receiver) {
          const value = Reflect.get(target, key, receiver);
          if (key !== "put") return typeof value === "function" ? value.bind(target) : value;
          return async (...args: Parameters<R2Bucket["put"]>) => {
            const put = await target.put(...args);
            if (!detached && String(args[0]).includes("/scratch/")) {
              detached = true;
              expect(beginDetach(git, movedTo)).toEqual({ ok: true });
            }
            return put;
          };
        },
      });
      return { begunIn, movedTo };
    });

  const networkNow = (stub: Stub) => inRepo(stub, ({ git }) => git.networkId());

  const scratchUnder = (stub: Stub, networkId: string) =>
    inRepo(stub, async ({ git }) => {
      const listed = await git.bucket.list({ prefix: `net/${networkId}/scratch/` });
      return listed.objects.length;
    });

  it("records the network it began in, not the one the detach moved to", async () => {
    const { stub } = await gcRepo();
    await moveRef(stub, "refs/heads/side", inject("gcFixtures").side, null);
    await setPolicy(stub, { sliceObjects: 1 });
    await queue(stub, "gc");
    const { begunIn, movedTo } = await detachDuringFirstWrite(stub);
    expect(await slice(stub, "gc")).toMatchObject({ state: "queued", cursor: true });
    expect(await networkNow(stub)).toBe(movedTo);
    expect((await savedCursor(stub, "gc"))?.networkId).toBe(begunIn);
  });

  it("deletes what it wrote under that network when it fails", async () => {
    const { stub } = await gcRepo();
    await moveRef(stub, "refs/heads/side", inject("gcFixtures").side, null);
    await queue(stub, "gc");
    const { begunIn, movedTo } = await detachDuringFirstWrite(stub);
    await inRepo(stub, (repo) => {
      repo.gcHooks = {
        afterSnapshot: () => {
          throw new Error("R2 put failed: 500 Internal Error");
        },
      };
    });
    expect(await slice(stub, "gc")).toMatchObject({ state: "queued" });
    // The run is named, marked to be given up: a cleanup that failed is finished by the retry.
    expect(await savedCursor(stub, "gc")).toMatchObject({
      v: 1,
      networkId: begunIn,
      cleanupPending: true,
    });
    expect(await networkNow(stub)).toBe(movedTo);
    expect(await scratchUnder(stub, begunIn)).toBe(0);
  });
});

describe("clearing a maintenance stop through the API", () => {
  /** A repository made through the API (it records events), its repack stopped on a missing base. */
  async function stoppedRepo() {
    const r = await releaseRepo(fixtures.split);
    await setPolicy(r.stub, { geometricFactor: 1000, sliceObjects: 2 });
    await queue(r.stub, "repack");
    expect((await slices(r.stub, "repack", 2)).at(-1)?.cursor).toBe(true);
    await breakPackReads(r.stub, missingBase);
    expect((await slice(r.stub, "repack")).state).toBe("failed");
    await inRepo(r.stub, ({ git }) => {
      // Reads work again: what stopped it is mended, or was never damage.
      delete (git.packStore as { openRange?: unknown }).openRange;
    });
    return r;
  }

  const stops = (r: ReleaseRepo, token = r.owner.token) =>
    json<{
      stops: { job: string; stop: number; epoch: number; error: string; stopped_at: number }[];
    }>(api("GET", `${r.path}/maintenance`, token));
  const clear = (r: ReleaseRepo, body: Record<string, unknown>, token = r.owner.token) =>
    json<Record<string, unknown>>(api("POST", `${r.path}/maintenance/clear-stop`, token, body));

  it("lists the stop, refuses a clear naming another job, generation or restore generation, and clears the one named", async () => {
    const r = await stoppedRepo();
    const listed = await stops(r);
    expect(listed.status).toBe(200);
    expect(listed.body.stops).toEqual([
      {
        job: "repack",
        stop: expect.any(Number),
        epoch: expect.any(Number),
        error: expect.stringMatching(/^storage damaged: repack write, .*missing-base/),
        stopped_at: expect.any(Number),
      },
    ]);
    const { stop, epoch } = listed.body.stops[0] as { stop: number; epoch: number };
    expect(await clear(r, { job: "gc", stop, epoch })).toMatchObject({
      status: 409,
      body: { code: "maintenance_not_stopped" },
    });
    expect(await clear(r, { job: "repack", stop: stop - 1, epoch })).toMatchObject({
      status: 409,
      body: { code: "stop_changed" },
    });
    expect(await clear(r, { job: "repack", stop, epoch: epoch + 1 })).toMatchObject({
      status: 409,
      body: { code: "stop_changed" },
    });
    expect((await stops(r)).body.stops).toHaveLength(1);
    expect(await clear(r, { job: "repack", stop, epoch })).toEqual({
      status: 200,
      body: { cleared: true, job: "repack", stop },
    });
    expect((await stops(r)).body.stops).toEqual([]);
    // Cleared already: the same generation names no stop.
    expect(await clear(r, { job: "repack", stop, epoch })).toMatchObject({
      status: 409,
      body: { code: "maintenance_not_stopped" },
    });
    const audit = await json<{ entries: { action: string }[] }>(
      api("GET", `${r.path}/audit?action=maintenance.clear_stop`, r.owner.token),
    );
    expect(audit.body.entries.map((e) => e.action)).toEqual(["maintenance.clear_stop"]);
  });

  it("keeps the stop when its audit entry cannot be written", async () => {
    const r = await stoppedRepo();
    const { stop, epoch } = (await stops(r)).body.stops[0] as { stop: number; epoch: number };
    await inRepo(r.stub, ({ git }) => {
      git.context.storage.sql
        .exec(
          `CREATE TRIGGER refuse_audit BEFORE INSERT ON audit_log
           BEGIN SELECT RAISE(ABORT, 'audit refused'); END`,
        )
        .toArray();
    });
    expect((await clear(r, { job: "repack", stop, epoch })).status).toBe(500);
    expect(await inRepo(r.stub, ({ git }) => git.jobs.get("repack")?.state)).toBe("failed");
    await inRepo(r.stub, ({ git }) => {
      git.context.storage.sql.exec("DROP TRIGGER refuse_audit").toArray();
    });
    expect((await stops(r)).body.stops).toMatchObject([{ job: "repack", stop, epoch }]);
  });

  it("queues the job again from its run marked to be given up, then the run starts over and completes", async () => {
    const r = await stoppedRepo();
    const { stop, epoch } = (await stops(r)).body.stops[0] as { stop: number; epoch: number };
    await inRepo(r.stub, ({ git }) => {
      git.context.storage.sql.exec("DELETE FROM jobs WHERE job_id = 'reachability'").toArray();
    });
    expect((await clear(r, { job: "repack", stop, epoch })).status).toBe(200);
    expect(await savedCursor(r.stub, "repack")).toMatchObject({ v: 1, cleanupPending: true });
    // With no stop left, the reachability check is queued too.
    expect(await inRepo(r.stub, ({ git }) => git.jobs.get("reachability")?.state)).toBe("queued");
    const cleaned = await slice(r.stub, "repack");
    expect(cleaned).toMatchObject({ state: "queued", lastError: null });
    expect(await savedCursor(r.stub, "repack")).toBeNull();
    const rest = await slices(r.stub, "repack", 40);
    expect(rest.at(-1)?.state).toBe("done");
    expect(await inRepo(r.stub, ({ git }) => maintenanceStopped(git))).toBe(false);
  });

  it("queues a sibling job that failed from its run marked to be given up", async () => {
    const r = await stoppedRepo();
    const { stop, epoch } = (await stops(r)).body.stops[0] as { stop: number; epoch: number };
    const run = { v: 1, runId: "01J00000000000000000000000", nonff: 0, sources: [], seq: 1 };
    await inRepo(r.stub, ({ git }) => {
      git.context.storage.sql
        .exec(
          `UPDATE jobs SET state = 'failed', last_error = 'R2 delete failed', cursor = ?
           WHERE job_id = 'reachability'`,
          new TextEncoder().encode(JSON.stringify(run)),
        )
        .toArray();
    });
    expect((await clear(r, { job: "repack", stop, epoch })).status).toBe(200);
    expect(await inRepo(r.stub, ({ git }) => git.jobs.get("reachability")?.state)).toBe("queued");
    expect(await savedCursor(r.stub, "reachability")).toEqual({ ...run, cleanupPending: true });
  });

  it("clears a stop recorded before runs were marked, giving up its run and its failed restarts", async () => {
    const r = await stoppedRepo();
    const { stop, epoch } = (await stops(r)).body.stops[0] as { stop: number; epoch: number };
    await inRepo(r.stub, ({ git }) => {
      const saved = JSON.parse(
        new TextDecoder().decode(git.jobs.get("repack")?.cursor as Uint8Array),
      ) as Record<string, unknown>;
      const { cleanupPending: _marked, ...run } = saved;
      git.context.storage.sql
        .exec(
          "UPDATE jobs SET cursor = ? WHERE job_id = 'repack'",
          new TextEncoder().encode(JSON.stringify({ ...run, restarts: 2 })),
        )
        .toArray();
    });
    expect((await clear(r, { job: "repack", stop, epoch })).status).toBe(200);
    const cursor = await savedCursor(r.stub, "repack");
    expect(cursor).toMatchObject({ v: 1, cleanupPending: true });
    expect(cursor).not.toHaveProperty("restarts");
  });

  it("is refused to a collaborator without admin access", async () => {
    const r = await stoppedRepo();
    const { stop, epoch } = (await stops(r)).body.stops[0] as { stop: number; epoch: number };
    const writer = await user();
    expect(
      (
        await api("PUT", `${r.path}/collaborators/${writer.handle}`, r.owner.token, {
          permission: "push",
        })
      ).status,
    ).toBe(200);
    expect((await stops(r, writer.token)).status).toBe(404);
    expect((await clear(r, { job: "repack", stop, epoch }, writer.token)).status).toBe(404);
    expect((await stops(r)).body.stops).toHaveLength(1);
  });
});
