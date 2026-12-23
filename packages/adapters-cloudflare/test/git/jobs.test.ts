import { evictDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  createDoMemoryBudget,
  enqueueReflogPrune,
  FinalJobError,
  JobQueue,
  REFLOG_RETENTION_MS,
  reflogPruneHandler,
} from "../../src/git/index.js";
import type { GitStorageContext } from "../../src/git/sql.js";
import { inProbe, newProbe } from "./harness.js";

const DAY = 24 * 60 * 60 * 1000;
const policy = { leaseMs: 1_000, maxAttempts: 3, backoffMs: 100, memoryRetryMs: 500 };

function withClock(context: GitStorageContext, clock: { now: number }): GitStorageContext {
  return { ...context, now: () => clock.now };
}

function seedReflog(context: GitStorageContext, old: number, recent: number, now: number) {
  for (let i = 0; i < old + recent; i++) {
    context.storage.sql.exec(
      "INSERT INTO reflog (ref, version, at) VALUES ('refs/heads/main', ?, ?)",
      i + 1,
      i < old ? now - REFLOG_RETENTION_MS - DAY : now - DAY,
    );
  }
}

const countReflog = (context: GitStorageContext) =>
  context.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM reflog").one().n;

describe("JobQueue and the reflog prune job", () => {
  it("prunes in slices, survives eviction mid-job, and keeps recent entries", async () => {
    const { stub } = await newProbe();
    const clock = { now: 10 * REFLOG_RETENTION_MS };
    const first = await inProbe(stub, async ({ git }) => {
      const context = withClock(git.context, clock);
      seedReflog(context, 250, 7, clock.now);
      const alarms: number[] = [];
      const jobs = new JobQueue(context, (at) => alarms.push(at), policy);
      const jobId = enqueueReflogPrune(jobs, clock.now);
      // One slice of 100 rows, then the slice "dies" with the object: its
      // claim (state running, lease) is left behind.
      const handler = reflogPruneHandler(context, 100);
      await jobs.runDue(
        {
          reflog_prune: {
            async runSlice(job) {
              const result = await handler.runSlice(job);
              clock.now += 1; // past the deadline below: no second slice
              return result;
            },
          },
        },
        createDoMemoryBudget(1024),
        clock.now + 1,
      );
      context.storage.sql.exec(
        "UPDATE jobs SET state = 'running', lease_expires_at = ? WHERE job_id = ?",
        clock.now + policy.leaseMs,
        jobId,
      );
      return { jobId, left: countReflog(context), alarms };
    });
    expect(first.left).toBe(257 - 100);
    expect(first.alarms.length).toBeGreaterThan(0);

    await evictDurableObject(stub);

    const second = await inProbe(stub, async ({ git }) => {
      const context = withClock(git.context, clock);
      const jobs = new JobQueue(context, () => {}, policy);
      const handlers = { reflog_prune: reflogPruneHandler(context, 100) };
      const memory = createDoMemoryBudget(1024);
      const blocked = await jobs.runDue(handlers, memory, clock.now + 10_000);
      clock.now += policy.leaseMs;
      const slices = await jobs.runDue(handlers, memory, clock.now + 10_000);
      return { blocked, slices, left: countReflog(context), job: jobs.get(first.jobId)?.state };
    });
    expect(second.blocked).toBe(0);
    expect(second.slices).toBe(3);
    expect(second.left).toBe(7);
    expect(second.job).toBe("done");
  });

  it("puts a job back for a later alarm when the memory pool is short", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      const alarms: number[] = [];
      const jobs = new JobQueue(context, (at) => alarms.push(at), policy);
      const jobId = jobs.enqueue("compact");
      const memory = createDoMemoryBudget(100);
      const held = memory.tryReserve(80);
      let ran = 0;
      const handlers = {
        compact: {
          memoryBytes: 50,
          async runSlice() {
            ran++;
            return { done: true as const };
          },
        },
      };
      const whileShort = await jobs.runDue(handlers, memory, clock.now + 10_000);
      const nextAlarm = alarms.at(-1);
      held?.release();
      clock.now += policy.memoryRetryMs;
      const afterRelease = await jobs.runDue(handlers, memory, clock.now + 10_000);
      return {
        whileShort,
        nextAlarm,
        afterRelease,
        ran,
        state: jobs.get(jobId),
        free: memory.stats().reservedBytes,
      };
    });
    expect(result.whileShort).toBe(0);
    expect(result.nextAlarm).toBe(1_000_000 + policy.memoryRetryMs);
    expect(result.afterRelease).toBe(1);
    expect(result.ran).toBe(1);
    expect(result.state).toMatchObject({ state: "done", attempts: 0 });
    expect(result.free).toBe(0);
  });

  it("retries a failing slice with backoff and gives up after the last attempt", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      const jobs = new JobQueue(context, () => {}, policy);
      const jobId = jobs.enqueue("archive");
      const handlers = {
        archive: {
          async runSlice(): Promise<never> {
            throw new Error("R2 unavailable");
          },
        },
      };
      const memory = createDoMemoryBudget(1024);
      const attempts: (number | undefined)[] = [];
      for (let i = 0; i < 4; i++) {
        await jobs.runDue(handlers, memory, clock.now + 10_000);
        attempts.push(jobs.get(jobId)?.attempts);
        clock.now += 10_000;
      }
      return { attempts, state: jobs.get(jobId)?.state };
    });
    expect(result.attempts).toEqual([1, 2, 3, 3]);
    expect(result.state).toBe("failed");
  });

  it("marks a job failed at once when its slice throws a final error", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const jobs = new JobQueue(withClock(git.context, clock), () => {}, policy);
      const jobId = jobs.enqueue("archive");
      const handlers = {
        archive: {
          async runSlice(): Promise<never> {
            throw new FinalJobError("the stored bytes are damaged");
          },
        },
      };
      await jobs.runDue(handlers, createDoMemoryBudget(1024), clock.now + 10_000);
      const row = git.context.storage.sql
        .exec<{ last_error: string }>("SELECT last_error FROM jobs WHERE job_id = ?", jobId)
        .one();
      return { job: jobs.get(jobId), error: row.last_error, due: jobs.nextAt() };
    });
    expect(result.job).toMatchObject({ state: "failed", attempts: 0 });
    expect(result.error).toBe("the stored bytes are damaged");
    expect(result.due).toBeNull();
  });

  it("keeps a final failure failed when the job was asked for again while the slice ran", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const jobs = new JobQueue(git.context, () => {}, policy);
      const jobId = "final";
      const running = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();
      let slices = 0;
      const handler = {
        async runSlice(): Promise<never> {
          slices++;
          running.resolve();
          await held.promise;
          throw new FinalJobError("the stored bytes are damaged");
        },
      };
      jobs.ensure("mergeability", jobId);
      const run = jobs.runDue(
        { mergeability: handler },
        createDoMemoryBudget(100),
        Date.now() + 60_000,
      );
      await running.promise;
      jobs.ensure("mergeability", jobId);
      held.resolve();
      await run;
      return { job: jobs.get(jobId), due: jobs.nextAt(), slices };
    });
    expect(result.job?.state).toBe("failed");
    expect(result.due).toBeNull();
    // Not queued again by the request and run once more.
    expect(result.slices).toBe(1);
  });

  it("checks a final failure's recheck as it records it, and queues the job again uncounted when it fails", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const jobs = new JobQueue(withClock(git.context, clock), () => {}, policy);
      const jobId = jobs.enqueue("archive", new TextEncoder().encode("started"));
      // What the recheck reads changes after the slice threw, before the queue records it.
      const view = { changed: false };
      const seen: boolean[] = [];
      const cursors: (string | null)[] = [];
      const handlers = {
        archive: {
          async runSlice(job: { cursor: Uint8Array | null }): Promise<{ done: true }> {
            cursors.push(job.cursor && new TextDecoder().decode(job.cursor));
            if (cursors.length > 1) return { done: true };
            throw new FinalJobError("the stored bytes are damaged", {
              holds: () => {
                seen.push(view.changed);
                return !view.changed;
              },
              otherwise: () => new TextEncoder().encode("again"),
            });
          },
        },
      };
      const thrown = {
        archive: {
          runSlice: (job: Parameters<(typeof handlers)["archive"]["runSlice"]>[0]) =>
            handlers.archive.runSlice(job).catch((error: unknown) => {
              view.changed = true;
              clock.now += 1; // past the deadline below: no second slice
              throw error;
            }),
        },
      };
      const memory = createDoMemoryBudget(1024);
      // One slice: the job is queued again, due at once.
      await jobs.runDue(thrown, memory, clock.now + 1);
      const job = jobs.get(jobId);
      const queued = {
        state: job?.state,
        attempts: job?.attempts,
        lastError: job?.lastError,
        cursor: job?.cursor && new TextDecoder().decode(job.cursor),
        due: jobs.nextAt(),
      };
      await jobs.runJob(jobId, thrown.archive, memory, clock.now + 10_000);
      return { seen, queued, cursors, now: clock.now, state: jobs.get(jobId)?.state };
    });
    expect(result.seen).toEqual([true]);
    expect(result.queued).toMatchObject({
      state: "queued",
      attempts: 0,
      lastError: null,
      cursor: "again",
      due: result.now,
    });
    expect(result.cursors).toEqual(["started", "again"]);
    expect(result.state).toBe("done");
  });

  it("records a final failure whose recheck holds, keeping the cursor it failed at", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const jobs = new JobQueue(git.context, () => {}, policy);
      const jobId = jobs.enqueue("archive", new TextEncoder().encode("started"));
      let otherwise = 0;
      const handler = {
        async runSlice(): Promise<never> {
          throw new FinalJobError("the stored bytes are damaged", {
            holds: () => true,
            otherwise: () => {
              otherwise++;
              return null;
            },
          });
        },
      };
      await jobs.runJob(jobId, handler, createDoMemoryBudget(1024), Date.now() + 10_000);
      const job = jobs.get(jobId);
      return {
        job,
        cursor: job?.cursor && new TextDecoder().decode(job.cursor),
        otherwise,
      };
    });
    expect(result.job).toMatchObject({
      state: "failed",
      lastError: "the stored bytes are damaged",
    });
    expect(result.cursor).toBe("started");
    expect(result.otherwise).toBe(0);
  });

  it("neither rechecks nor records a final failure from a slice taken over meanwhile", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const jobs = new JobQueue(git.context, () => {}, policy);
      const jobId = jobs.enqueue("archive", new TextEncoder().encode("started"));
      const called: string[] = [];
      const handler = {
        async runSlice(): Promise<never> {
          git.context.storage.sql
            .exec("UPDATE jobs SET claim = claim + 1 WHERE job_id = ?", jobId)
            .toArray();
          throw new FinalJobError("the stored bytes are damaged", {
            holds: () => {
              called.push("holds");
              return true;
            },
            otherwise: () => {
              called.push("otherwise");
              return null;
            },
          });
        },
      };
      const ran = await jobs.runJob(
        jobId,
        handler,
        createDoMemoryBudget(1024),
        Date.now() + 10_000,
      );
      return { ran, called, job: jobs.get(jobId) };
    });
    expect(result.ran).toMatchObject({ state: "busy" });
    expect(result.called).toEqual([]);
    expect(result.job).toMatchObject({ state: "running", lastError: null });
  });

  it("restarts a failed job only while it is still the failure named: its claim and error", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const jobs = new JobQueue(git.context, () => {}, policy);
      const jobId = jobs.enqueue("archive", new TextEncoder().encode("at"));
      const fail = (message: string) => ({
        async runSlice(): Promise<never> {
          throw new FinalJobError(message);
        },
      });
      const memory = createDoMemoryBudget(1024);
      const claimOf = () =>
        git.context.storage.sql
          .exec<{ claim: number }>("SELECT claim FROM jobs WHERE job_id = ?", jobId)
          .one().claim;
      await jobs.runJob(jobId, fail("damaged: first"), memory, Date.now() + 10_000);
      const first = claimOf();
      const mark = (stored: Uint8Array | null) =>
        new TextEncoder().encode(`${stored ? new TextDecoder().decode(stored) : "none"}+marked`);
      const otherError = jobs.restartFailed("archive", jobId, {
        claim: first,
        errorPrefix: "other",
        cursor: mark,
      });
      const staleClaim = jobs.restartFailed("archive", jobId, {
        claim: first - 1,
        errorPrefix: "damaged",
        cursor: mark,
      });
      const untouched = jobs.get(jobId);
      const cleared = jobs.restartFailed("archive", jobId, {
        claim: first,
        errorPrefix: "damaged",
        cursor: mark,
      });
      const restarted = { ...jobs.get(jobId), claim: claimOf() };
      const again = jobs.restartFailed("archive", jobId, {
        claim: first,
        errorPrefix: "damaged",
        cursor: mark,
      });
      // A newer failure has a newer claim: a request naming the first one leaves it.
      await jobs.runJob(jobId, fail("damaged: second"), memory, Date.now() + 10_000);
      const second = { ...jobs.get(jobId), claim: claimOf() };
      const stale = jobs.restartFailed("archive", jobId, {
        claim: first,
        errorPrefix: "damaged",
        cursor: mark,
      });
      const missing = jobs.restartFailed("archive", "no-such-job", {
        claim: 1,
        errorPrefix: "damaged",
        cursor: mark,
      });
      return {
        first,
        otherError,
        staleClaim,
        untouched,
        cleared,
        restarted: {
          ...restarted,
          cursor: restarted?.cursor && new TextDecoder().decode(restarted.cursor),
        },
        again,
        second,
        stale,
        missing,
        afterStale: jobs.get(jobId),
      };
    });
    expect(result.otherError).toBe(false);
    expect(result.staleClaim).toBe(false);
    expect(result.untouched).toMatchObject({ state: "failed", lastError: "damaged: first" });
    expect(result.cleared).toBe(true);
    expect(result.restarted).toMatchObject({
      state: "queued",
      attempts: 0,
      lastError: null,
      cursor: "at+marked",
      claim: result.first + 1,
    });
    expect(result.again).toBe(false);
    expect(result.second?.state).toBe("failed");
    expect(result.second?.claim).toBeGreaterThan(result.first);
    expect(result.stale).toBe(false);
    expect(result.missing).toBe(false);
    expect(result.afterStale).toMatchObject({ state: "failed", lastError: "damaged: second" });
  });

  it("counts a slice that returns a failure as a failed attempt, from the cursor it chose", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const jobs = new JobQueue(
        withClock(git.context, clock),
        () => {},
        policy,
        undefined,
        () => 0,
      );
      const jobId = jobs.enqueue("archive", new Uint8Array([7]));
      const handlers = {
        archive: {
          runSlice: () =>
            Promise.resolve({
              done: false as const,
              cursor: null,
              runAfterMs: 0,
              failure: new Error("checkpoint lost"),
            }),
        },
      };
      const steps: {
        attempts: number | undefined;
        state: string | undefined;
        cursor: boolean;
        dueIn: number | null;
      }[] = [];
      for (let i = 0; i < policy.maxAttempts; i++) {
        await jobs.runDue(handlers, createDoMemoryBudget(1024), clock.now + 10_000);
        const job = jobs.get(jobId);
        const due = jobs.nextAt();
        steps.push({
          attempts: job?.attempts,
          state: job?.state,
          cursor: job?.cursor != null,
          dueIn: due === null ? null : due - clock.now,
        });
        clock.now += 10_000;
      }
      return steps;
    });
    expect(result).toEqual([
      { attempts: 1, state: "queued", cursor: false, dueIn: policy.backoffMs },
      { attempts: 2, state: "queued", cursor: false, dueIn: 2 * policy.backoffMs },
      { attempts: 3, state: "failed", cursor: false, dueIn: null },
    ]);
  });

  it("spreads each retry from its back-off up to half again, one draw a failure", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      const alarms: number[] = [];
      const draws = [0, 1 - Number.EPSILON, 0.5, 0.25];
      let drawn = 0;
      const jobs = new JobQueue(
        context,
        (at) => alarms.push(at),
        policy,
        undefined,
        () => {
          const draw = draws[drawn++];
          if (draw === undefined) throw new Error("no draw left");
          return draw;
        },
      );
      const low = jobs.enqueue("archive", null, clock.now - 1);
      const high = jobs.enqueue("compact");
      const failing = {
        async runSlice(): Promise<never> {
          throw new Error("D1 unavailable");
        },
      };
      const handlers = { archive: failing, compact: failing };
      const memory = createDoMemoryBudget(1024);
      const dueAt = (jobId: string) =>
        context.storage.sql
          .exec<{ next_run_at: number }>("SELECT next_run_at FROM jobs WHERE job_id = ?", jobId)
          .one().next_run_at;
      const start = clock.now;
      await jobs.runDue(handlers, memory, clock.now + 10_000);
      const first = { low: dueAt(low) - start, high: dueAt(high) - start, alarm: alarms.at(-1) };
      clock.now = dueAt(low) - 1;
      const early = await jobs.runDue(handlers, memory, clock.now + 10_000);
      clock.now = dueAt(high);
      const secondStart = clock.now;
      await jobs.runDue(handlers, memory, clock.now + 10_000);
      const second = { low: dueAt(low) - secondStart, high: dueAt(high) - secondStart };
      clock.now += 10_000;
      await jobs.runDue(handlers, memory, clock.now + 10_000);
      return {
        first,
        early,
        second,
        states: [jobs.get(low)?.state, jobs.get(high)?.state],
        drawn,
      };
    });
    expect(result.first).toEqual({
      low: policy.backoffMs,
      high: policy.backoffMs + policy.backoffMs / 2 - 1,
      alarm: 1_000_000 + policy.backoffMs,
    });
    expect(result.early).toBe(0);
    expect(result.second).toEqual({
      low: 2 * policy.backoffMs + policy.backoffMs / 2,
      high: 2 * policy.backoffMs + policy.backoffMs / 4,
    });
    expect(result.states).toEqual(["failed", "failed"]);
    expect(result.drawn).toBe(4);
  });

  it("retries at the back-off itself when the random source gives a value outside [0, 1)", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      const delays: number[] = [];
      for (const draw of [1, -0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        const jobs = new JobQueue(
          context,
          () => {},
          policy,
          undefined,
          () => draw,
        );
        const jobId = jobs.enqueue("archive");
        const start = clock.now;
        await jobs.runDue(
          {
            archive: {
              async runSlice(): Promise<never> {
                throw new Error("R2 unavailable");
              },
            },
          },
          createDoMemoryBudget(1024),
          clock.now + 10_000,
        );
        const due = context.storage.sql
          .exec<{ next_run_at: number }>("SELECT next_run_at FROM jobs WHERE job_id = ?", jobId)
          .one().next_run_at;
        delays.push(due - start);
        clock.now += 10_000;
      }
      return delays;
    });
    expect(result).toEqual([100, 100, 100, 100]);
  });

  it("draws nothing for a slice's own delay or a short pool", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      let drawn = 0;
      const jobs = new JobQueue(
        context,
        () => {},
        policy,
        undefined,
        () => {
          drawn++;
          return 0.9;
        },
      );
      const later = jobs.enqueue("archive");
      const short = jobs.enqueue("compact");
      const memory = createDoMemoryBudget(100);
      const held = memory.tryReserve(80);
      const start = clock.now;
      let slices = 0;
      await jobs.runDue(
        {
          archive: {
            async runSlice() {
              slices++;
              return slices === 1
                ? { done: false as const, cursor: null, runAfterMs: 300 }
                : { done: true as const };
            },
          },
          compact: { memoryBytes: 50, runSlice: async () => ({ done: true as const }) },
        },
        memory,
        clock.now + 10_000,
      );
      held?.release();
      const dueAt = (jobId: string) =>
        context.storage.sql
          .exec<{ next_run_at: number }>("SELECT next_run_at FROM jobs WHERE job_id = ?", jobId)
          .one().next_run_at - start;
      return { later: dueAt(later), short: dueAt(short), drawn };
    });
    expect(result).toEqual({ later: 300, short: policy.memoryRetryMs, drawn: 0 });
  });
  it("a slice that checkpoints and then fails is retried from its checkpoint; a taken-over slice cannot checkpoint", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      const jobs = new JobQueue(context, () => {}, policy);
      const memory = createDoMemoryBudget(1024);
      const jobId = jobs.enqueue("archive", new Uint8Array([1]));
      const seen: number[] = [];
      const handler = {
        async runSlice(job: Parameters<JobQueue["checkpoint"]>[0]) {
          seen.push(job.cursor?.[0] ?? -1);
          if (job.cursor?.[0] === 1) {
            // The slice's effect and its next cursor commit together, then it fails.
            context.storage.transactionSync(() => {
              if (!jobs.checkpoint(job, new Uint8Array([2]))) throw new Error("taken over");
            });
            throw new Error("cleanup failed");
          }
          return { done: true as const };
        },
      };
      await jobs.runDue({ archive: handler }, memory, clock.now + 10_000);
      const afterFailure = jobs.get(jobId);
      clock.now += 10_000;
      await jobs.runDue({ archive: handler }, memory, clock.now + 10_000);
      const stale = jobs.checkpoint(
        { jobId, kind: "archive", cursor: null, attempts: 0, lastAttempt: false, claim: 1 },
        new Uint8Array([9]),
      );
      return { seen, afterFailure, stale, final: jobs.get(jobId) };
    });
    expect(result.seen).toEqual([1, 2]);
    expect(result.afterFailure).toEqual({
      state: "queued",
      attempts: 1,
      cursor: new Uint8Array([2]),
      lastError: "cleanup failed",
    });
    expect(result.stale).toBe(false);
    expect(result.final?.state).toBe("done");
  });

  it("ignores what a runner records after its claim expired and another run took the job", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      const jobs = new JobQueue(context, () => {}, policy);
      const memory = createDoMemoryBudget(1024);
      const outcomes: Record<string, unknown> = {};
      for (const ending of ["checkpoint", "throw"] as const) {
        const jobId = jobs.enqueue("archive", new Uint8Array([0]));
        let started!: () => void;
        const running = new Promise<void>((resolve) => {
          started = resolve;
        });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        // A: claims the job and is still waiting (on R2, say) when its lease ends.
        let aSlices = 0;
        const a = jobs.runJob(
          jobId,
          {
            async runSlice() {
              if (aSlices++ > 0) return { done: true };
              started();
              await gate;
              if (ending === "throw") throw new Error("A's late failure");
              return { done: false, cursor: new Uint8Array([0xaa]) };
            },
          },
          memory,
          clock.now + 10_000,
        );
        await running;
        clock.now += policy.leaseMs;
        const b = await jobs.runJob(
          jobId,
          {
            async runSlice(job) {
              return job.cursor?.[0] === 0
                ? { done: false, cursor: new Uint8Array([0xbb]), runAfterMs: 0 }
                : { done: true };
            },
          },
          memory,
          clock.now + 10_000,
        );
        release();
        const late = await a;
        outcomes[ending] = { b, late, job: jobs.get(jobId) };
      }
      return outcomes;
    });
    for (const ending of ["checkpoint", "throw"]) {
      expect(result[ending]).toEqual({
        b: { slices: 2, state: "done" },
        late: { slices: 0, state: "busy" },
        job: { state: "done", attempts: 0, cursor: new Uint8Array([0xbb]), lastError: null },
      });
    }
  });
  it("starts no slice once the invocation has nearly spent its internal-call budget, and leaves the rest to the alarm", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      const alarms: number[] = [];
      // A fake invocation counter: each slice makes 4 internal calls.
      const invocation = { internal: 0 };
      const jobs = new JobQueue(
        context,
        (at) => alarms.push(at),
        { ...policy, maxInternalCalls: 10 },
        () => invocation.internal,
      );
      const memory = createDoMemoryBudget(1024);
      const jobId = jobs.enqueue("archive", new Uint8Array([0]));
      const handler = {
        async runSlice(job: { cursor: Uint8Array | null }) {
          invocation.internal += 4;
          const step = (job.cursor?.[0] ?? 0) + 1;
          return step === 5
            ? { done: true as const }
            : { done: false as const, cursor: new Uint8Array([step]) };
        },
      };
      const due = await jobs.runDue({ archive: handler }, memory, clock.now + 10_000);
      const afterDue = { calls: invocation.internal, job: jobs.get(jobId), alarm: alarms.at(-1) };
      const spent = await jobs.runJob(jobId, handler, memory, clock.now + 10_000);
      invocation.internal = 0;
      const next = await jobs.runJob(jobId, handler, memory, clock.now + 10_000);
      return { due, afterDue, spent, next, calls: invocation.internal };
    });
    expect(result.due).toBe(3);
    expect(result.afterDue).toEqual({
      calls: 12,
      job: { state: "queued", attempts: 0, cursor: new Uint8Array([3]), lastError: null },
      alarm: 1_000_000,
    });
    expect(result.spent).toEqual({ slices: 0, state: "queued" });
    expect(result.next).toEqual({ slices: 2, state: "done" });
    expect(result.calls).toBe(8);
  });
});

describe("slices that end their invocation", () => {
  it("run once an invocation, in runDue and in runJob: its clock may not have moved, its CPU has", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      // The clock does not move (as in Workers while code runs without I/O).
      // Verified for deployed Workers:
      // https://developers.cloudflare.com/workers/runtime-apis/performance/.
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      const alarms: number[] = [];
      const jobs = new JobQueue(context, (at) => alarms.push(at), policy);
      const memory = createDoMemoryBudget(1024);
      // The heavy job is due first, so the order does not depend on ids.
      const heavy = jobs.enqueue("archive", new Uint8Array([0]), clock.now - 1);
      jobs.enqueue("compact", new Uint8Array([0]), clock.now);
      const ran: string[] = [];
      const step = (name: string, end: boolean) => ({
        async runSlice(job: { cursor: Uint8Array | null }) {
          ran.push(name);
          const at = (job.cursor?.[0] ?? 0) + 1;
          return at === 3
            ? { done: true as const }
            : { done: false as const, cursor: new Uint8Array([at]), endInvocation: end };
        },
      });
      const handlers = { archive: step("heavy", true), compact: step("light", false) };
      const first = await jobs.runDue(handlers, memory, clock.now + 10_000);
      const firstRan = [...ran];
      const fresh = jobs.enqueue("archive", new Uint8Array([0]));
      const viaRunJob = await jobs.runJob(fresh, handlers.archive, memory, clock.now + 10_000);
      return {
        first,
        firstRan,
        viaRunJob,
        heavy: jobs.get(heavy)?.state,
        rearmed: alarms.at(-1),
      };
    });
    expect(result.first).toBe(1);
    expect(result.firstRan).toEqual(["heavy"]);
    expect(result.heavy).toBe("queued");
    expect(result.rearmed).toBe(1_000_000);
    expect(result.viaRunJob).toEqual({ slices: 1, state: "queued" });
  });

  it("end their invocation even when their job was taken over meanwhile", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      const jobs = new JobQueue(context, () => {}, policy);
      const memory = createDoMemoryBudget(1024);
      const first = jobs.enqueue("archive", null, clock.now - 1);
      const behind = jobs.enqueue("compact", null, clock.now);
      const ran: string[] = [];
      const handlers = {
        archive: {
          async runSlice() {
            ran.push("ending");
            jobs.restart("archive", first);
            return { done: true as const, endInvocation: true };
          },
        },
        compact: {
          async runSlice() {
            ran.push("behind");
            return { done: true as const };
          },
        },
      };
      await jobs.runDue(handlers, memory, clock.now + 10_000);
      return { ran, behind: jobs.get(behind)?.state };
    });
    expect(result).toEqual({ ran: ["ending"], behind: "queued" });
  });

  it("end their invocation when done too", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      const jobs = new JobQueue(context, () => {}, policy);
      const memory = createDoMemoryBudget(1024);
      jobs.enqueue("archive", null, clock.now - 1);
      const behind = jobs.enqueue("compact", null, clock.now);
      const ran: string[] = [];
      const handlers = {
        archive: {
          async runSlice() {
            ran.push("finishing");
            return { done: true as const, endInvocation: true };
          },
        },
        compact: {
          async runSlice() {
            ran.push("behind");
            return { done: true as const };
          },
        },
      };
      const slices = await jobs.runDue(handlers, memory, clock.now + 10_000);
      return { slices, ran, behind: jobs.get(behind)?.state };
    });
    expect(result).toEqual({ slices: 1, ran: ["finishing"], behind: "queued" });
  });
});

describe("memory admission and delays", () => {
  it("lets a run whose lease expired keep its claim while the pool is short", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      const jobs = new JobQueue(context, () => {}, policy);
      const jobId = jobs.enqueue("compact");
      const memory = createDoMemoryBudget(100);
      // A slice that holds the pool and outlives its lease.
      let release: () => void = () => {};
      let started: () => void = () => {};
      const running = new Promise<void>((resolve) => {
        started = resolve;
      });
      const slow = {
        compact: {
          memoryBytes: 80,
          // The first slice waits to be released; later ones finish the job.
          runSlice: (job: { cursor: Uint8Array | null }) =>
            job.cursor
              ? Promise.resolve({ done: true as const })
              : new Promise<{ done: false; cursor: Uint8Array }>((resolve) => {
                  release = () => resolve({ done: false, cursor: Uint8Array.of(7) });
                  started();
                }),
        },
      };
      const first = jobs.runDue(slow, memory, clock.now + 10_000);
      await running;
      clock.now += policy.leaseMs + 1;
      // Another run finds the lease expired but no memory: it must not take the job.
      const second = await jobs.runDue(slow, memory, clock.now + 10_000);
      release();
      await first;
      return { second, job: jobs.get(jobId) };
    });
    expect(result.second).toBe(0);
    expect(result.job).toMatchObject({ state: "done", cursor: Uint8Array.of(7), attempts: 0 });
  });

  it("does not run a slice that asked to go on later again in the same run", async () => {
    const { stub } = await newProbe();
    const slices = await inProbe(stub, async ({ git }) => {
      const jobs = new JobQueue(git.context, () => {}, policy);
      const jobId = jobs.enqueue("compact");
      let runs = 0;
      const outcome = await jobs.runJob(
        jobId,
        {
          async runSlice() {
            runs++;
            return { done: false as const, cursor: null, runAfterMs: 60_000 };
          },
        },
        createDoMemoryBudget(100),
        Date.now() + 10_000,
      );
      return { runs, outcome };
    });
    expect(slices.runs).toBe(1);
    expect(slices.outcome).toMatchObject({ slices: 1, state: "queued" });
  });
});

describe("a claim that fails", () => {
  it("gives the slice's memory back, in runDue and in runJob", async () => {
    const { stub } = await newProbe();
    const reserved = await inProbe(stub, async ({ git }) => {
      let failNext = false;
      const storage = new Proxy(git.context.storage, {
        get(target, property) {
          if (property !== "transactionSync") {
            const value = Reflect.get(target, property);
            return typeof value === "function" ? value.bind(target) : value;
          }
          return <T>(fn: () => T): T => {
            if (failNext) {
              failNext = false;
              throw new Error("the claim failed");
            }
            return target.transactionSync(fn);
          };
        },
      });
      const jobs = new JobQueue({ ...git.context, storage }, () => {}, policy);
      const memory = createDoMemoryBudget(100);
      const handlers = {
        compact: { memoryBytes: 60, runSlice: async () => ({ done: true as const }) },
      };
      const jobId = jobs.enqueue("compact");
      failNext = true;
      await expect(jobs.runDue(handlers, memory, Date.now() + 10_000)).rejects.toThrow(
        "the claim failed",
      );
      const afterDue = memory.stats().reservedBytes;
      failNext = true;
      await expect(
        jobs.runJob(jobId, handlers.compact, memory, Date.now() + 10_000),
      ).rejects.toThrow("the claim failed");
      const afterJob = memory.stats().reservedBytes;
      const ran = await jobs.runJob(jobId, handlers.compact, memory, Date.now() + 10_000);
      return { afterDue, afterJob, ran };
    });
    expect(reserved).toEqual({ afterDue: 0, afterJob: 0, ran: { slices: 1, state: "done" } });
  });
});

describe("a job requested again while its slice runs", () => {
  const nextRun = (context: GitStorageContext, jobId: string) =>
    context.storage.sql
      .exec<{ state: string; next_run_at: number; attempts: number }>(
        "SELECT state, next_run_at, attempts FROM jobs WHERE job_id = ?",
        jobId,
      )
      .one();

  it("is queued again when the slice ends done after its last look at the work", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const jobs = new JobQueue(git.context, () => {}, policy);
      const jobId = "wake";
      const work: number[] = [];
      const handled: number[] = [];
      const lastLook = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();
      let slices = 0;
      const handler = {
        async runSlice() {
          slices++;
          handled.push(...work.splice(0));
          if (slices === 1) {
            lastLook.resolve();
            await held.promise;
          }
          return { done: true as const };
        },
      };
      jobs.ensure("mergeability", jobId);
      const running = jobs.runDue(
        { mergeability: handler },
        createDoMemoryBudget(100),
        Date.now() + 60_000,
      );
      await lastLook.promise;
      work.push(1);
      const queued = jobs.ensure("mergeability", jobId);
      held.resolve();
      const ran = await running;
      return { queued, ran, slices, handled, job: jobs.get(jobId) };
    });
    expect(result).toMatchObject({ queued: false, ran: 2, slices: 2, handled: [1] });
    expect(result.job?.state).toBe("done");
  });

  it("is queued again at the time asked for, from no cursor and no attempts", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      const jobs = new JobQueue(context, () => {}, policy);
      const jobId = jobs.enqueue("compact", Uint8Array.of(3));
      context.storage.sql.exec("UPDATE jobs SET attempts = 2 WHERE job_id = ?", jobId);
      const before = nextRun(context, jobId).attempts;
      const held = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const running = jobs.runDue(
        {
          compact: {
            async runSlice() {
              started.resolve();
              await held.promise;
              return { done: true as const };
            },
          },
        },
        createDoMemoryBudget(100),
        clock.now + 60_000,
      );
      await started.promise;
      jobs.ensure("compact", jobId, { runAt: clock.now + 5_000 });
      jobs.ensure("compact", jobId, { runAt: clock.now + 2_000 });
      jobs.ensure("compact", jobId, { runAt: clock.now + 9_000 });
      held.resolve();
      const ran = await running;
      return { before, ran, row: nextRun(context, jobId), job: jobs.get(jobId), now: clock.now };
    });
    expect(result.before).toBe(2);
    expect(result.ran).toBe(1);
    expect(result.row).toEqual({ state: "queued", next_run_at: result.now + 2_000, attempts: 0 });
    expect(result.job?.cursor).toBeNull();
  });

  it("runs at the earlier of its slice's own delay and the time asked for", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      const jobs = new JobQueue(context, () => {}, policy);
      const jobId = jobs.enqueue("compact");
      const held = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const running = jobs.runDue(
        {
          compact: {
            async runSlice() {
              started.resolve();
              await held.promise;
              clock.now += 1; // past the deadline: no second slice in this run
              return { done: false as const, cursor: Uint8Array.of(9), runAfterMs: 60_000 };
            },
          },
        },
        createDoMemoryBudget(100),
        clock.now + 1,
      );
      await started.promise;
      const askedAt = clock.now;
      jobs.ensure("compact", jobId);
      held.resolve();
      await running;
      return { askedAt, row: nextRun(context, jobId), job: jobs.get(jobId) };
    });
    expect(result.row).toEqual({ state: "queued", next_run_at: result.askedAt, attempts: 0 });
    expect(result.job?.cursor).toEqual(Uint8Array.of(9));
  });

  it("is queued again, not failed, when its last attempt fails", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      const jobs = new JobQueue(context, () => {}, { ...policy, maxAttempts: 1 });
      const jobId = jobs.enqueue("compact");
      const held = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      const running = jobs.runDue(
        {
          compact: {
            async runSlice() {
              started.resolve();
              await held.promise;
              clock.now += 1;
              throw new Error("boom");
            },
          },
        },
        createDoMemoryBudget(100),
        clock.now + 1,
      );
      await started.promise;
      const askedAt = clock.now;
      jobs.ensure("compact", jobId);
      held.resolve();
      await running;
      return { askedAt, row: nextRun(context, jobId) };
    });
    expect(result.row).toEqual({ state: "queued", next_run_at: result.askedAt, attempts: 0 });
  });

  it("is not run again for a request its own slice made", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const jobs = new JobQueue(git.context, () => {}, policy);
      const jobId = "self";
      let slices = 0;
      const handler = {
        async runSlice() {
          slices++;
          await Promise.resolve();
          if (slices <= 3) jobs.ensure("mergeability", jobId);
          return slices < 3 ? { done: false as const, cursor: null } : { done: true as const };
        },
      };
      jobs.ensure("mergeability", jobId);
      const ran = await jobs.runDue(
        { mergeability: handler },
        createDoMemoryBudget(100),
        Date.now() + 60_000,
      );
      return { ran, job: jobs.get(jobId) };
    });
    expect(result).toMatchObject({ ran: 3, job: { state: "done" } });
  });

  it("records a request once, and nothing of it once another run took the job over", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const written: number[] = [];
      const context: GitStorageContext = {
        ...withClock(git.context, clock),
        metrics: {
          ...git.context.metrics,
          count: (name: string, dims: Record<string, string>, value: unknown = 1) => {
            if (name === "do.rows_written" && dims.op === "jobs.ensure")
              written.push(Number(value));
          },
        } as GitStorageContext["metrics"],
      };
      const jobs = new JobQueue(context, () => {}, policy);
      const jobId = jobs.enqueue("compact");
      const held = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      let slices = 0;
      const handler = {
        async runSlice() {
          slices++;
          if (slices === 1) {
            started.resolve();
            await held.promise;
          }
          return { done: true as const };
        },
      };
      const memory = createDoMemoryBudget(100);
      const stale = jobs.runDue({ compact: handler }, memory, clock.now + 1);
      await started.promise;
      jobs.ensure("compact", jobId);
      jobs.ensure("compact", jobId);
      const writes = [...written];
      clock.now += policy.leaseMs;
      const successor = await jobs.runDue({ compact: handler }, memory, clock.now + 1);
      held.resolve();
      await stale;
      return { writes, successor, slices, row: nextRun(context, jobId) };
    });
    expect(result.writes).toEqual([2]);
    expect(result.successor).toBe(1);
    expect(result.slices).toBe(2);
    expect(result.row.state).toBe("done");
  });
});

describe("consecutive failures", () => {
  const noCalls = () => 0;
  const atBackOff = () => 0;
  const memory = () => createDoMemoryBudget(1024);
  const row = (context: GitStorageContext, jobId: string) =>
    context.storage.sql
      .exec<{
        state: string;
        attempts: number;
        last_error: string | null;
        next_run_at: number;
        cursor: ArrayBuffer | null;
      }>(
        "SELECT state, attempts, last_error, next_run_at, cursor FROM jobs WHERE job_id = ?",
        jobId,
      )
      .one();

  /** A slice that never returns (its object died): released at the end so nothing dangles. */
  function dying() {
    const gates: (() => void)[] = [];
    const waiting: { slices: number; resolve: () => void }[] = [];
    let slices = 0;
    return {
      get slices() {
        return slices;
      },
      /** Resolves once `count` slices have started. */
      entered(count: number): Promise<void> {
        if (slices >= count) return Promise.resolve();
        const { promise, resolve } = Promise.withResolvers<void>();
        waiting.push({ slices: count, resolve });
        return promise;
      },
      async runSlice(): Promise<{ done: true }> {
        slices++;
        for (const waiter of waiting) if (slices >= waiter.slices) waiter.resolve();
        await new Promise<void>((resolve) => gates.push(resolve));
        return { done: true };
      },
      release: () => {
        for (const open of gates) open();
      },
    };
  }

  it("never exhausts a job that records progress between failures", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      const jobs = new JobQueue(context, () => {}, policy, noCalls, atBackOff);
      const jobId = jobs.enqueue("archive");
      let slice = 0;
      const handlers = {
        archive: {
          async runSlice() {
            if (slice++ % 2 === 1) throw new Error("R2 hiccup");
            return {
              done: false as const,
              cursor: Uint8Array.of(slice),
              runAfterMs: 1,
              progress: true,
            };
          },
        },
      };
      const attempts: number[] = [];
      for (let i = 0; i < 12; i++) {
        await jobs.runDue(handlers, memory(), clock.now + 1);
        attempts.push(row(context, jobId).attempts);
        clock.now += 10_000;
      }
      return { attempts, state: row(context, jobId).state };
    });
    expect(result.attempts).toEqual([0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1]);
    expect(result.state).toBe("queued");
  });

  it("counts a failure that also says progress as a failed attempt", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      const jobs = new JobQueue(context, () => {}, policy, noCalls, atBackOff);
      const jobId = jobs.enqueue("archive");
      const handlers = {
        archive: {
          runSlice: () =>
            Promise.resolve({
              done: false as const,
              cursor: Uint8Array.of(1),
              runAfterMs: 0,
              progress: true,
              failure: new Error("restarted"),
            }),
        },
      };
      const attempts: number[] = [];
      for (let i = 0; i < 2; i++) {
        await jobs.runDue(handlers, memory(), clock.now + 1);
        attempts.push(row(context, jobId).attempts);
        clock.now += 10_000;
      }
      return attempts;
    });
    expect(result).toEqual([1, 2]);
  });

  it("keeps counting across a busy result that records no progress, and says which attempt is the last", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      const jobs = new JobQueue(context, () => {}, policy, noCalls, atBackOff);
      const jobId = jobs.enqueue("archive", Uint8Array.of(7));
      let slice = 0;
      const last: boolean[] = [];
      const handlers = {
        archive: {
          async runSlice(job: { lastAttempt: boolean; cursor: Uint8Array | null }) {
            last.push(job.lastAttempt);
            if (slice++ % 2 === 1)
              return { done: false as const, cursor: job.cursor, runAfterMs: 50 };
            throw new Error("D1 hiccup");
          },
        },
      };
      for (let i = 0; i < 6; i++) {
        await jobs.runDue(handlers, memory(), clock.now + 1);
        clock.now += 10_000;
      }
      return { last, slices: slice, row: row(context, jobId) };
    });
    expect(result.slices).toBe(5);
    expect(result.last).toEqual([false, false, false, true, true]);
    expect(result.row).toMatchObject({ state: "failed", attempts: 3, last_error: "D1 hiccup" });
  });

  it("counts an expired-lease takeover once, in runDue and in runJob", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      const jobs = new JobQueue(context, () => {}, policy, noCalls, atBackOff);
      const counts: number[] = [];
      const lost = dying();
      for (const entry of ["runDue", "runJob"] as const) {
        const jobId = jobs.enqueue("archive");
        const run = () =>
          entry === "runDue"
            ? jobs.runDue({ archive: lost }, memory(), clock.now + 1)
            : jobs.runJob(jobId, lost, memory(), clock.now + 1);
        void run();
        await lost.entered(lost.slices + 1);
        clock.now += policy.leaseMs;
        const taken = lost.entered(lost.slices + 1);
        // One run takes the job over; the other finds it leased and returns.
        await Promise.all([taken, Promise.race([run(), run()])]);
        counts.push(row(context, jobId).attempts);
      }
      lost.release();
      return { counts, slices: lost.slices };
    });
    expect(result.counts).toEqual([1, 1]);
    expect(result.slices).toBe(4);
  });

  it("ends repeated takeovers through the handler's exhausted path, without running the slice again", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      const jobs = new JobQueue(context, () => {}, policy, noCalls, atBackOff);
      const jobId = jobs.enqueue("archive");
      const lost = dying();
      const exhausted: number[] = [];
      const handler = {
        runSlice: () => lost.runSlice(),
        async exhausted(job: { attempts: number }) {
          exhausted.push(job.attempts);
        },
      };
      const runs: Promise<number>[] = [];
      for (let i = 0; i <= policy.maxAttempts; i++) {
        runs.push(jobs.runDue({ archive: handler }, memory(), clock.now + 1));
        if (i < policy.maxAttempts) await lost.entered(i + 1);
        clock.now += policy.leaseMs;
      }
      await runs.at(-1);
      lost.release();
      return { slices: lost.slices, exhausted, row: row(context, jobId) };
    });
    expect(result.slices).toBe(policy.maxAttempts);
    expect(result.exhausted).toEqual([policy.maxAttempts]);
    expect(result.row).toMatchObject({
      state: "failed",
      attempts: policy.maxAttempts,
      last_error: null,
    });
  });

  it("runs a failed exhausted path again at the next claim, never the slice", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      const jobs = new JobQueue(context, () => {}, policy, noCalls, atBackOff);
      const jobId = jobs.enqueue("archive", Uint8Array.of(5));
      context.storage.sql.exec(
        "UPDATE jobs SET state = 'running', attempts = ?, lease_expires_at = ? WHERE job_id = ?",
        policy.maxAttempts - 1,
        clock.now,
        jobId,
      );
      let slices = 0;
      let hooks = 0;
      const handler = {
        async runSlice() {
          slices++;
          return { done: true as const };
        },
        async exhausted() {
          if (hooks++ === 0) throw new Error("cleanup unavailable");
        },
      };
      await jobs.runDue({ archive: handler }, memory(), clock.now + 1);
      const afterFailedHook = row(context, jobId);
      clock.now = afterFailedHook.next_run_at;
      await jobs.runDue({ archive: handler }, memory(), clock.now + 1);
      return { slices, hooks, afterFailedHook, end: row(context, jobId) };
    });
    expect(result.slices).toBe(0);
    expect(result.hooks).toBe(2);
    expect(result.afterFailedHook).toMatchObject({
      state: "queued",
      attempts: policy.maxAttempts,
      last_error: null,
      cursor: Uint8Array.of(5).buffer,
    });
    expect(result.end.state).toBe("failed");
  });

  it("backs a job with no exhausted path off after repeated takeovers, keeping its cursor", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      const jobs = new JobQueue(context, () => {}, policy, noCalls, atBackOff);
      const jobId = jobs.enqueue("archive", Uint8Array.of(9));
      context.storage.sql.exec(
        "UPDATE jobs SET state = 'running', attempts = ?, lease_expires_at = ?, last_error = 'earlier' WHERE job_id = ?",
        policy.maxAttempts - 1,
        clock.now,
        jobId,
      );
      let slices = 0;
      await jobs.runDue(
        {
          archive: {
            async runSlice() {
              slices++;
              return { done: true as const };
            },
          },
        },
        memory(),
        clock.now + 1,
      );
      return { slices, now: clock.now, row: row(context, jobId) };
    });
    expect(result.slices).toBe(0);
    expect(result.row).toEqual({
      state: "queued",
      attempts: 0,
      last_error: "earlier",
      next_run_at: result.now + policy.backoffMs * 2 ** (policy.maxAttempts - 1),
      cursor: Uint8Array.of(9).buffer,
    });
  });

  it("runs the exhausted path outside the slice, so a request it makes queues the job again", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      const jobs = new JobQueue(context, () => {}, policy, noCalls, atBackOff);
      const jobId = "sweep";
      jobs.ensure("archive", jobId);
      context.storage.sql.exec(
        "UPDATE jobs SET state = 'running', attempts = ?, lease_expires_at = ? WHERE job_id = ?",
        policy.maxAttempts - 1,
        clock.now,
        jobId,
      );
      await jobs.runDue(
        {
          archive: {
            async runSlice() {
              return { done: true as const };
            },
            async exhausted() {
              jobs.ensure("archive", jobId, { runAt: clock.now + 5_000 });
            },
          },
        },
        memory(),
        clock.now + 1,
      );
      return { now: clock.now, row: row(context, jobId) };
    });
    expect(result.row).toMatchObject({
      state: "queued",
      attempts: 0,
      next_run_at: result.now + 5_000,
    });
  });

  it("arms the alarm and waits for the claim to be durable before the slice; a failed wait runs nothing", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const clock = { now: 1_000_000 };
      const context = withClock(git.context, clock);
      const events: string[] = [];
      let sync: "ok" | "fail" = "ok";
      const jobs = new JobQueue(
        context,
        (at) => events.push(`alarm ${at - clock.now}`),
        policy,
        noCalls,
        atBackOff,
        async () => {
          events.push("durable");
          if (sync === "fail") throw new Error("storage unavailable");
        },
      );
      const handler = {
        async runSlice() {
          events.push("slice");
          return { done: true as const };
        },
      };
      const first = jobs.enqueue("archive");
      events.length = 0;
      await jobs.runJob(first, handler, memory(), clock.now + 1);
      const ordered = [...events];
      sync = "fail";
      events.length = 0;
      const second = jobs.enqueue("archive");
      const failed = await jobs.runJob(second, handler, memory(), clock.now + 1);
      return {
        ordered,
        failed,
        sliced: events.includes("slice"),
        row: row(context, second),
        now: clock.now,
      };
    });
    expect(result.ordered.slice(0, 3)).toEqual([`alarm ${policy.leaseMs}`, "durable", "slice"]);
    expect(result.failed).toEqual({ slices: 0, state: "busy" });
    expect(result.sliced).toBe(false);
    expect(result.row).toMatchObject({
      state: "queued",
      attempts: 0,
      next_run_at: result.now + policy.memoryRetryMs,
    });
  });

  it("runs nothing for a claim restarted while it waited to be durable", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const held = Promise.withResolvers<void>();
      const waiting = Promise.withResolvers<void>();
      const jobs = new JobQueue(
        git.context,
        () => {},
        policy,
        noCalls,
        atBackOff,
        async () => {
          waiting.resolve();
          await held.promise;
        },
      );
      const jobId = "restarted";
      jobs.ensure("archive", jobId);
      let slices = 0;
      const running = jobs.runJob(
        jobId,
        {
          async runSlice() {
            slices++;
            return { done: true as const };
          },
        },
        memory(),
        Date.now() + 60_000,
      );
      await waiting.promise;
      jobs.restart("archive", jobId);
      held.resolve();
      const ran = await running;
      return { ran, slices, state: jobs.get(jobId)?.state };
    });
    expect(result.slices).toBe(0);
    expect(result.ran).toEqual({ slices: 0, state: "busy" });
    expect(result.state).toBe("queued");
  });

  it("restarts a job from the cursor it is given, a new job and a finished one alike", async () => {
    const { stub } = await newProbe();
    const result = await inProbe(stub, async ({ git }) => {
      const jobs = new JobQueue(git.context, () => {}, policy);
      const seen: (string | null)[] = [];
      const handler = {
        async runSlice(job: { cursor: Uint8Array | null }) {
          seen.push(job.cursor ? new TextDecoder().decode(job.cursor) : null);
          return { done: true as const };
        },
      };
      jobs.restart("archive", "seeded", { cursor: new TextEncoder().encode("first") });
      await jobs.runJob("seeded", handler, memory(), Date.now() + 60_000);
      jobs.restart("archive", "seeded", { cursor: new TextEncoder().encode("second") });
      await jobs.runJob("seeded", handler, memory(), Date.now() + 60_000);
      jobs.restart("archive", "seeded");
      await jobs.runJob("seeded", handler, memory(), Date.now() + 60_000);
      return seen;
    });
    expect(result).toEqual(["first", "second", null]);
  });
});
