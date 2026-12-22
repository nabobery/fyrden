// A maintenance rewrite plans across slices, within each slice's R2 call
// budget, and is refused before it reads an index or allocates an output
// when it cannot fit the policy's limits: fresh, resumed while planning,
// and resumed from a checkpoint saved before plans were (which must plan
// again in one go).
import { createWorkersZlib } from "@fyrden/adapters-cloudflare";
import { type RepoGitStorage, scratchPrefix } from "@fyrden/adapters-cloudflare/git";
import { compactPacks, type PackId } from "@fyrden/git-core";
import { describe, expect, inject, it } from "vitest";
import { newRunId } from "../src/git/maintenance/ids.js";
import type { MaintenancePolicy } from "../src/git/maintenance/policy.js";
import {
  REWRITE_REFUSED,
  type RewriteOutcome,
  RewriteRefusedError,
  type RewriteState,
  rewriteSlice,
} from "../src/git/maintenance/rewrite.js";
import { LoadedPacks, scratchKey } from "../src/git/maintenance/storage.js";
import { loadFixture } from "./helpers/fetch-repo.js";
import {
  blobOid,
  buildPack,
  commitLive,
  type Entry,
  encoder,
  hex,
  makeDelta,
  noise,
  storePack,
} from "./helpers/hand-packs.js";
import { packStates, runJob, setPolicy, testPolicy } from "./helpers/maintenance.js";
import { inRepo, newRepo } from "./helpers/repo-git.js";

const fixtures = inject("fetchFixtures");

const SOURCES = 8;
/** Per source, a base, a delta of it, and fillers; the last source repeats the first's base. */
const versions = Array.from({ length: SOURCES }, (_, s) => {
  const base = encoder.encode(`${noise(s + 1, 2000)}\nversion 0\n`);
  const next = encoder.encode(`${noise(s + 1, 2000)}\nversion 1\n`);
  const fillers = Array.from({ length: 30 }, (_, i) =>
    encoder.encode(`${noise(1000 * (s + 1) + i, 150)}\n`),
  );
  return { base, next, fillers };
});
const objects = new Map(
  versions
    .flatMap(({ base, next, fillers }) => [base, next, ...fillers])
    .map((data) => [blobOid(data), data] as const),
);

async function storeSources(git: RepoGitStorage): Promise<PackId[]> {
  const ids: PackId[] = [];
  for (const [s, { base, next, fillers }] of versions.entries()) {
    const entries: Entry[] = [
      { kind: "blob", data: base },
      { kind: "ofs", base: 0, delta: makeDelta(base, next) },
      ...fillers.map((data) => ({ kind: "blob" as const, data })),
    ];
    if (s === SOURCES - 1) entries.push({ kind: "blob", data: versions[0]?.base as Uint8Array });
    ids.push(await storePack(git, buildPack(entries), `unit-${s}`, objects));
  }
  commitLive(git, ids);
  return ids;
}

function contextOf(
  git: RepoGitStorage,
  runId: string,
  policy: Partial<MaintenancePolicy> = {},
  deadline = Number.POSITIVE_INFINITY,
) {
  return {
    git,
    policy: testPolicy(policy),
    run: { runId, networkId: git.networkId() },
    holder: "test",
    counter: { calls: 0 },
    deadline,
  };
}

const outputRows = (git: RepoGitStorage) =>
  git.context.storage.sql
    .exec<{ n: number }>("SELECT COUNT(*) AS n FROM packs WHERE state IN ('pending', 'discarded')")
    .toArray()[0]?.n ?? 0;

async function scratchNames(git: RepoGitStorage, runId: string): Promise<string[]> {
  const prefix = scratchPrefix(git.networkId(), runId);
  const page = await git.bucket.list({ prefix });
  return page.objects.map((o) => o.key.slice(prefix.length)).sort();
}

async function packBytes(git: RepoGitStorage, packId: PackId): Promise<Uint8Array> {
  const row = git.registry.get(packId);
  const object = (await git.bucket.get(row?.r2Key as string)) as R2ObjectBody;
  return new Uint8Array(await object.arrayBuffer());
}

/** The pack `compactPacks` writes from the sources in one go: what every rewrite must write. */
async function oneGo(git: RepoGitStorage, sources: readonly PackId[]): Promise<Uint8Array> {
  const loaded = await LoadedPacks.load(git, sources, { calls: 0 });
  try {
    const chunks: Uint8Array[] = [];
    const done = await compactPacks(
      loaded.packs.map((p) => ({ packId: p.packId, packLength: p.bytes, idx: p.idx })),
      {
        read: git.packStore.openRange.bind(git.packStore),
        sink: { write: async (chunk) => void chunks.push(new Uint8Array(chunk)) },
        zlib: createWorkersZlib(),
        memory: git.memory,
      },
    );
    done.release();
    const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  } finally {
    loaded.release();
  }
}

/**
 * The tightest budget every slice of `SOURCES` sources accepts: each index,
 * the plan's lookup, its place, its save (2) and one read.
 */
const TIGHT = SOURCES + 1 + 1 + 2 + 1;

/** A policy that never writes keeping deltas (no source set fits one slice) and plans in many slices. */
const tight = (): Partial<MaintenancePolicy> => ({ sliceObjects: 1, sliceR2Calls: TIGHT });

describe("a rewrite planned across slices", () => {
  it("stays within each slice's R2 calls, resumes after a lost slice, cleans its scratch, and writes the one-go pack", async () => {
    const { stub } = await newRepo();
    const result = await inRepo(stub, async ({ git }) => {
      const sources = await storeSources(git);
      const expected = hex(await oneGo(git, sources));
      const runId = newRunId(git);
      const policy = tight();
      const calls: number[] = [];
      const phases: (string | undefined)[] = [];
      let state: RewriteState | undefined;
      let outcome: RewriteOutcome | undefined;
      let lostOnce = false;
      for (let slice = 0; slice < 500; slice++) {
        const context = contextOf(git, runId, policy);
        outcome = await rewriteSlice(context, { kind: "gc", sources }, state);
        calls.push(context.counter.calls);
        if (outcome.done) break;
        phases.push(outcome.state.phase);
        // The third planning slice is lost with its cursor: the next resumes from the one before.
        if (outcome.state.phase === "plan" && outcome.state.seq === 3 && !lostOnce) {
          lostOnce = true;
          continue;
        }
        state = outcome.state;
      }
      if (!outcome?.done) throw new Error("the rewrite did not finish");
      return {
        maxCalls: Math.max(...calls),
        planningSlices: phases.filter((p) => p === "plan").length,
        lostOnce,
        same: hex(await packBytes(git, outcome.packId)) === expected,
        scratch: await scratchNames(git, runId),
      };
    });
    expect(result.maxCalls).toBeLessThanOrEqual(TIGHT);
    expect(result.planningSlices).toBeGreaterThan(2);
    expect(result.lostOnce).toBe(true);
    expect(result.same).toBe(true);
    expect(result.scratch).toEqual([]);
  });

  it("starts planning again in a new output when its planning checkpoint is damaged", async () => {
    const { stub } = await newRepo();
    const result = await inRepo(stub, async ({ git }) => {
      const sources = await storeSources(git);
      const expected = hex(await oneGo(git, sources));
      const runId = newRunId(git);
      const run = { runId, networkId: git.networkId() };
      const first = await rewriteSlice(
        contextOf(git, runId, tight()),
        { kind: "gc", sources },
        undefined,
      );
      if (first.done || first.state.phase !== "plan")
        throw new Error("planning did not span slices");
      const damaged = first.state.packId;
      await git.bucket.put(
        scratchKey(run, `rw-${damaged.toLowerCase()}-planning-${first.state.seq}`),
        new Uint8Array([1, 2, 3]),
      );
      let outcome = await rewriteSlice(
        contextOf(git, runId, tight()),
        { kind: "gc", sources },
        first.state,
      );
      for (let slice = 0; !outcome.done; slice++) {
        if (slice > 500) throw new Error("the rewrite did not finish");
        outcome = await rewriteSlice(contextOf(git, runId), { kind: "gc", sources }, outcome.state);
      }
      return {
        damagedState: git.registry.get(damaged)?.state,
        newOutput: outcome.packId !== damaged,
        same: hex(await packBytes(git, outcome.packId)) === expected,
        scratch: await scratchNames(git, runId),
      };
    });
    expect(result).toEqual({ damagedState: "discarded", newOutput: true, same: true, scratch: [] });
  });
});

describe("a rewrite over a limit", () => {
  const limits: [string, Partial<MaintenancePolicy>, string][] = [
    ["sources", { maxRewriteSources: SOURCES - 1 }, "sources"],
    ["objects", { maxRewriteObjects: 10 }, "objects"],
    ["source bytes", { maxRewriteSourceBytes: 1000 }, "source-bytes"],
    ["R2 calls", { sliceR2Calls: TIGHT - 2 }, "r2-calls"],
  ];

  it.each(limits)(
    "is refused fresh, by %s, before it reads an index or allocates an output",
    async (_, policy, limit) => {
      const { stub } = await newRepo();
      const result = await inRepo(stub, async ({ git }) => {
        const sources = await storeSources(git);
        const context = contextOf(git, newRunId(git), { sliceObjects: 1, ...policy });
        const before = outputRows(git);
        const error = await rewriteSlice(context, { kind: "gc", sources }, undefined).catch(
          (e) => e,
        );
        return {
          refused: error instanceof RewriteRefusedError,
          code: (error as RewriteRefusedError).code,
          limit: (error as RewriteRefusedError).limit,
          message: (error as Error).message,
          calls: context.counter.calls,
          outputs: outputRows(git) - before,
        };
      });
      expect(result).toMatchObject({
        refused: true,
        code: REWRITE_REFUSED,
        limit,
        calls: 0,
        outputs: 0,
      });
      expect(result.message.startsWith(`${REWRITE_REFUSED}:`)).toBe(true);
    },
  );

  it.each(limits)(
    "is refused while planning, by %s, discarding its output and scratch",
    async (_, policy, limit) => {
      const { stub } = await newRepo();
      const result = await inRepo(stub, async ({ git }) => {
        const sources = await storeSources(git);
        const runId = newRunId(git);
        const first = await rewriteSlice(
          contextOf(git, runId, tight()),
          { kind: "gc", sources },
          undefined,
        );
        if (first.done || first.state.phase !== "plan")
          throw new Error("planning did not span slices");
        const context = contextOf(git, runId, { ...tight(), ...policy });
        const error = await rewriteSlice(context, { kind: "gc", sources }, first.state).catch(
          (e) => e,
        );
        return {
          limit: (error as RewriteRefusedError).limit,
          calls: context.counter.calls,
          output: git.registry.get(first.state.packId)?.state,
          leased: git.leases.leased([first.state.packId]).size,
          scratch: await scratchNames(git, runId),
        };
      });
      expect(result).toEqual({ limit, calls: 0, output: "discarded", leased: 0, scratch: [] });
    },
  );

  /** A rewrite part-way through writing whose plan is deleted, as one begun before plans were saved. */
  async function withoutSavedPlan(git: RepoGitStorage, runId: string, sources: PackId[]) {
    let outcome = await rewriteSlice(
      contextOf(git, runId, { sliceObjects: 1 }),
      { kind: "gc", sources },
      undefined,
    );
    while (!outcome.done && outcome.state.phase === "plan")
      outcome = await rewriteSlice(
        contextOf(git, runId, { sliceObjects: 1 }),
        { kind: "gc", sources },
        outcome.state,
      );
    if (outcome.done) throw new Error("the rewrite finished");
    const run = { runId, networkId: git.networkId() };
    await git.bucket.delete(scratchKey(run, `rw-${outcome.state.packId.toLowerCase()}-plan`));
    return outcome.state;
  }

  it.each(limits)(
    "is refused resumed without a saved plan, by %s, before it reads an index",
    async (_, policy, limit) => {
      const { stub } = await newRepo();
      const result = await inRepo(stub, async ({ git }) => {
        const sources = await storeSources(git);
        const runId = newRunId(git);
        const state = await withoutSavedPlan(git, runId, sources);
        const context = contextOf(git, runId, { sliceObjects: 1, ...policy });
        const error = await rewriteSlice(context, { kind: "gc", sources }, state).catch((e) => e);
        return {
          limit: (error as RewriteRefusedError).limit,
          // The plan's lookup only: it tells whether the slice must plan again in one go.
          calls: context.counter.calls,
          output: git.registry.get(state.packId)?.state,
          leased: git.leases.leased([state.packId]).size,
        };
      });
      expect(result).toEqual({ limit, calls: 1, output: "discarded", leased: 0 });
    },
  );

  it("is refused resumed without a saved plan when planning again in one go would pass the slice's calls", async () => {
    const { stub } = await newRepo();
    const result = await inRepo(stub, async ({ git }) => {
      const sources = await storeSources(git);
      const runId = newRunId(git);
      const state = await withoutSavedPlan(git, runId, sources);
      // Enough for a slice that resumes from a saved plan, not for one that reads every header too.
      const policy = { sliceObjects: 1, sliceR2Calls: TIGHT + SOURCES };
      const context = contextOf(git, runId, policy);
      const error = await rewriteSlice(context, { kind: "gc", sources }, state).catch((e) => e);
      return { limit: (error as RewriteRefusedError).limit, calls: context.counter.calls };
    });
    expect(result).toEqual({ limit: "r2-calls", calls: 1 });
  });

  it("ends the repack job failed with the refusal, its packs left as they were", async () => {
    const { stub } = await newRepo();
    await setPolicy(stub, { geometricFactor: 1000, maxRewriteSourceBytes: 1 });
    await loadFixture(stub, fixtures.split, { allReachable: true });
    const before = await packStates(stub);
    const ran = await runJob(stub, "repack");
    const lastError = await inRepo(stub, ({ git }) => git.jobs.get("repack")?.lastError);
    expect(ran.state).toBe("failed");
    expect(lastError?.startsWith(`${REWRITE_REFUSED}:`)).toBe(true);
    expect(await packStates(stub)).toEqual(before);
  });
});
