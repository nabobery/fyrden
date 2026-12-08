import { afterEach, describe, expect, it } from "vitest";
import type { MemoryBudget, MemoryReservation } from "../../src/ports/memory-budget.js";
import { UploadPackError } from "../../src/upload-pack/errors.js";
import { fetchPlanMemoryBytes, planFetch } from "../../src/upload-pack/fetch.js";
import {
  commit,
  fetchArgs,
  hexOid,
  openUploadPackRepo,
  Scratch,
  serve,
  sourceRepo,
} from "./support.js";

/*
 * A fetch plan's share of memory (`fetchPlanMemoryBytes`), which the
 * repository object reserves before the plan holds anything: what the plan
 * holds at once besides its tables and the packs' indexes.
 */

const MiB = 1024 * 1024;
const scratch = new Scratch();
afterEach(() => scratch.cleanup());

/** `memory`, recording the most it held at once. */
function recording(memory: MemoryBudget) {
  let held = 0;
  let peak = 0;
  const tracked = (reservation: MemoryReservation): MemoryReservation => {
    held += reservation.bytes;
    peak = Math.max(peak, held);
    let released = false;
    return {
      bytes: reservation.bytes,
      release() {
        if (released) return;
        released = true;
        held -= reservation.bytes;
        reservation.release();
      },
    };
  };
  const budget: MemoryBudget = {
    reserve: async (bytes, signal) => tracked(await memory.reserve(bytes, signal)),
    tryReserve: (bytes) => {
      const reservation = memory.tryReserve(bytes);
      return reservation && tracked(reservation);
    },
  };
  return { budget, peak: () => peak };
}

describe("a fetch plan's share of memory", () => {
  it("is the reader's delta-base cache, a regenerated pack's range and its writer's chunk", () => {
    expect(fetchPlanMemoryBytes()).toBe(16 * MiB + 8 * MiB + 1 * MiB);
    expect(fetchPlanMemoryBytes({ rangeBytes: MiB })).toBe(18 * MiB);
  });

  it("covers what a regenerated plan holds at once, but for its small tables", async () => {
    const source = await sourceRepo(scratch);
    await commit(source, { "a.txt": "1\n", "dir/b.txt": "b\n" }, "one");
    const second = await commit(source, { "a.txt": "2\n" }, "two");
    const tip = await commit(source, { "a.txt": "3\n", "dir/c.txt": "c\n" }, "three");
    const loaded = await openUploadPackRepo(await serve(scratch, source));
    const memory = recording(loaded.repository.memory);
    const args = fetchArgs({ wants: [hexOid(tip)], haves: [hexOid(second)] });
    const plan = await planFetch({ ...loaded.repository, memory: memory.budget }, args, {
      framing: "transport",
    });
    expect(plan.pack?.kind).toBe("regenerated");
    expect(memory.peak()).toBeGreaterThanOrEqual(fetchPlanMemoryBytes());
    expect(memory.peak() - fetchPlanMemoryBytes()).toBeLessThan(64 * 1024);
  });

  it("propagates a RangeError from the regenerated pack's sink", async () => {
    const source = await sourceRepo(scratch);
    await commit(source, { "a.txt": "1\n" }, "one");
    const first = await commit(source, { "a.txt": "2\n" }, "two");
    const tip = await commit(source, { "a.txt": "3\n" }, "three");
    const { repository } = await openUploadPackRepo(await serve(scratch, source));
    const failure = new RangeError("sink rejected the pack bytes");
    const materialised = {
      ...repository.materialised,
      begin(key: string) {
        const writer = repository.materialised.begin(key);
        return {
          ...writer,
          async write() {
            throw failure;
          },
        };
      },
    };
    await expect(
      planFetch(
        { ...repository, materialised },
        fetchArgs({ wants: [hexOid(tip)], haves: [hexOid(first)] }),
        { framing: "transport" },
      ),
    ).rejects.toBe(failure);
  });

  it("refuses a fetch as too large when writing its pack needs more than the whole budget", async () => {
    const source = await sourceRepo(scratch);
    await commit(source, { "a.txt": "1\n" }, "one");
    const first = await commit(source, { "a.txt": "2\n" }, "two");
    const tip = await commit(source, { "a.txt": "3\n" }, "three");
    const loaded = await openUploadPackRepo(await serve(scratch, source));
    const inner = loaded.repository.memory;
    // A budget of 20 MiB, and a regenerated pack's read range past it.
    const whole = 20 * MiB;
    const tooBig = (bytes: number) => {
      if (bytes > whole) throw new RangeError(`${bytes} bytes exceed the whole budget`);
    };
    const memory: MemoryBudget = {
      reserve: async (bytes, signal) => {
        tooBig(bytes);
        return inner.reserve(bytes, signal);
      },
      tryReserve: (bytes) => {
        tooBig(bytes);
        return inner.tryReserve(bytes);
      },
    };
    const plan = planFetch(
      { ...loaded.repository, memory },
      fetchArgs({ wants: [hexOid(tip)], haves: [hexOid(first)] }),
      { framing: "transport", limits: { rangeBytes: 24 * MiB } },
    );
    await expect(plan).rejects.toThrow(UploadPackError);
    await expect(plan).rejects.toMatchObject({ code: "too-large" });
  });
});
