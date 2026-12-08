import { describe, expect, it } from "vitest";
import {
  EntryTable,
  entryTablePeakBytes,
  OidList,
  oidListPeakBytes,
} from "../../src/pack-write/entry-table.js";
import type { MemoryBudget } from "../../src/ports/memory-budget.js";

function tracking() {
  let held = 0;
  let peak = 0;
  const budget: MemoryBudget = {
    async reserve(bytes) {
      held += bytes;
      peak = Math.max(peak, held);
      let released = false;
      return {
        bytes,
        release() {
          if (released) return;
          released = true;
          held -= bytes;
        },
      };
    },
    tryReserve() {
      throw new Error("not used");
    },
  };
  return { budget, peak: () => peak };
}

const oid = new Uint8Array(20);
const counts = [1, 255, 256, 257, 600, 1024, 5000];

describe("the most the writer's tables hold while they grow", () => {
  for (const count of counts) {
    it(`is what an entry table of ${count} reserves`, async () => {
      const memory = tracking();
      const table = new EntryTable(memory.budget, count);
      for (let i = 0; i < count; i++) await table.add(oid, i, 0, 0);
      expect(entryTablePeakBytes(count)).toBe(memory.peak());
    });

    it(`is what a REF_DELTA list of ${count} reserves`, async () => {
      const memory = tracking();
      const list = new OidList(memory.budget);
      for (let i = 0; i < count; i++) await list.add(oid, i);
      expect(oidListPeakBytes(count)).toBe(memory.peak());
    });
  }
});
