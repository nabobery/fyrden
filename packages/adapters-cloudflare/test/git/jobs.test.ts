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
    expect(result.attempts).toEqual([1, 2, 2, 2]);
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
      { attempts: 2, state: "failed", cursor: false, dueIn: null },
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
        { jobId, kind: "archive", cursor: null, attempts: 0, claim: 1 },
        new Uint8Array([9]),
      );
      return { seen, afterFailure, stale, final: jobs.get(jobId) };
    });
    expect(result.seen).toEqual([1, 2]);
    expect(result.afterFailure).toEqual({
      state: "queued",
      attempts: 1,
      cursor: new Uint8Array([2]),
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
        job: { state: "done", attempts: 0, cursor: new Uint8Array([0xbb]) },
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
      job: { state: "queued", attempts: 0, cursor: new Uint8Array([3]) },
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
          count: (name: string, dims: Record<string, string>, value = 1) => {
            if (name === "do.rows_written" && dims.op === "jobs.ensure") written.push(value);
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
