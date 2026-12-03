// Maintenance jobs that fail: stored data that is damaged (a missing delta
// base, a corrupt entry, a reachable object missing) ends the job `failed`
// at once with what was found, and stops repack, collection and the
// reachability check for the repository until the stop is cleared; any
// other failure retries with backoff, starting the run again from nothing
// after repeated failures, until the job's attempts are spent. Slices are
// run one at a time, explicitly; nothing waits on an alarm.
import { newUlid, packObjectKey, type RepoGitStorage } from "@fyrden/adapters-cloudflare/git";
import { createLogger } from "@fyrden/adapters-cloudflare/obs";
import { oidFromHex, PackError, type PackId, PackWriteError } from "@fyrden/git-core";
import { describe, expect, inject, it } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { maintenanceHandlers } from "../src/git/maintenance/handlers.js";
import { MarkSession, markName } from "../src/git/maintenance/mark.js";
import {
  maintenanceStopped,
  scheduleAfterCommit,
  scheduleGc,
} from "../src/git/maintenance/schedule.js";
import { scratchRun } from "../src/git/maintenance/storage.js";
import { beginDetach } from "../src/network/detach.js";
import { collectionBegins } from "../src/network/pull-import.js";
import { loadFixture } from "./helpers/fetch-repo.js";
import { DAY, gcRepo, moveRef } from "./helpers/gc.js";
import { advance, packStates, setPolicy, testPolicy } from "./helpers/maintenance.js";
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
function slice(stub: Stub, jobId: JobId): Promise<Step> {
  return inRepo(stub, async (repo) => {
    const { git } = repo;
    const errors: Record<string, unknown>[] = [];
    const metrics: Step["metrics"][number][] = [];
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
        log: createLogger({ test: "maintenance.failures" }, (level, line) => {
          if (level === "error") errors.push(JSON.parse(line) as Record<string, unknown>);
        }),
        gc: repo.gcHooks,
        roots: () => repo.gcRoots(),
        heldRoots: () => repo.gcRunRoots(),
        collectionBegins: () => collectionBegins(git),
      });
      await git.jobs.runJob(jobId, handlers[jobId] as never, git.memory, 0);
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

/** The run id the job's saved cursor names. */
const savedRunId = (stub: Stub, jobId: JobId) =>
  inRepo(stub, ({ git }) => {
    const cursor = git.jobs.get(jobId)?.cursor;
    return cursor
      ? (JSON.parse(new TextDecoder().decode(cursor)) as { runId: string }).runId
      : null;
  });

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
    let broken = false;
    const steps = await slices(stub, "gc", 40, async (step) => {
      // Once the run has marked and saved its decision, every source read finds the damage.
      if (!broken && step.cursor) {
        broken = true;
        await breakPackReads(stub, missingBase);
      }
    });
    expect(broken).toBe(true);
    expect(steps.at(-1)?.state).toBe("failed");
    expect(steps.length).toBeLessThanOrEqual(3);
    expect(steps.at(-1)?.lastError).toMatch(/^storage damaged: .*missing-base/);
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

  it("collection: damage read from packs replaced under the run starts it again, not a stop", async () => {
    const { stub } = await gcRepo();
    await moveRef(stub, "refs/heads/side", inject("gcFixtures").side, null);
    await advance(stub, 91 * DAY);
    await queue(stub, "gc");
    let replaced = false;
    const steps = await slices(stub, "gc", 40, async (step) => {
      if (replaced || !step.cursor) return;
      replaced = true;
      // As a detach does: the run's sources are superseded once their objects were copied.
      await inRepo(stub, ({ git }) => {
        git.context.storage.sql
          .exec("UPDATE packs SET state = 'superseded' WHERE state IN ('live', 'garbage')")
          .toArray();
      });
      await breakPackReads(
        stub,
        () => new PackWriteError("corrupt-source", "copied entry does not match its CRC32"),
      );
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
          const next = `net_${newUlid()}`;
          expect(beginDetach(git, next)).toEqual({ ok: true });
          return next;
        });
      await queue(stub, jobId);
      for (let i = 0; i < 5 && (await scratch(networks[0] as string)) === 0; i++)
        expect((await slice(stub, jobId)).state).toBe("queued");
      expect(await scratch(networks[0] as string)).toBeGreaterThan(0);
      // A slice after the first detach began reads where the run saved its place, and saves it again.
      networks.push(await detach());
      const run = await savedRunId(stub, jobId);
      const after = await slice(stub, jobId);
      expect([after.state, after.attempts, after.lastError]).toEqual(["queued", 0, null]);
      // The same run went on (it was not started again).
      expect(await savedRunId(stub, jobId)).toBe(run);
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
    const after = await inRepo(stub, ({ git }) => {
      const policy = testPolicy({ reachabilityDelayMs: 0, repackDelayMs: 0, gcDelayMs: 0 });
      scheduleAfterCommit(git, policy, true);
      scheduleGc(git, git.context.now());
      return {
        stopped: maintenanceStopped(git),
        repack: git.jobs.get("repack")?.state,
        gc: git.jobs.get("gc")?.state,
        retire: git.jobs.get("retire-packs")?.state,
      };
    });
    expect(after).toMatchObject({
      stopped: true,
      repack: "failed",
      gc: undefined,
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
    // The run starts again after a delay, not at once.
    expect(restarts[0]?.dueInMs).toBeGreaterThan(0);
    expect(restarts[0]?.cursor).toBe(false);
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
    const restart = steps.find((s) => s.lastError !== null && !s.cursor);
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
              expect(beginDetach(git, `net_${newUlid()}`)).toEqual({ ok: true });
            }
            return put;
          };
        },
      });
      return begunIn;
    });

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
    const begunIn = await detachDuringFirstWrite(stub);
    expect(await slice(stub, "gc")).toMatchObject({ state: "queued", cursor: true });
    expect((await savedCursor(stub, "gc"))?.networkId).toBe(begunIn);
  });

  it("deletes what it wrote under that network when it fails", async () => {
    const { stub } = await gcRepo();
    await moveRef(stub, "refs/heads/side", inject("gcFixtures").side, null);
    await queue(stub, "gc");
    const begunIn = await detachDuringFirstWrite(stub);
    await inRepo(stub, (repo) => {
      repo.gcHooks = {
        afterSnapshot: () => {
          throw new Error("R2 put failed: 500 Internal Error");
        },
      };
    });
    expect(await slice(stub, "gc")).toMatchObject({ state: "queued", cursor: false });
    expect(await scratchUnder(stub, begunIn)).toBe(0);
  });
});
