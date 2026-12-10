import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { HasherFactory } from "../../src/ports/hasher.js";
import { createMemoryBudget } from "../../testing/fakes/memory-budget.js";
import { buildPack, gitOid, text } from "../pack/pack-builder.js";
import { regenerate } from "../pack-write/support.js";

const data = text("regenerated object\n");
const oid = gitOid("blob", data);
const packs = [buildPack([{ kind: "blob", data }]).bytes];
const objects = new Map([[oid, { type: "blob" as const, data }]]);

function memory(firstCopies: boolean) {
  const budget = createMemoryBudget(64 * 1024 * 1024);
  return firstCopies ? { ...budget, tryReserve: () => undefined } : budget;
}

describe("regenerated pack trailer hashing", () => {
  it.each([false, true])(
    "delegates only the trailer stream to the port (first copies: %s)",
    async (firstCopies) => {
      const expected = await regenerate(packs, objects, [oid], { memory: memory(firstCopies) });
      let created = 0;
      let digests = 0;
      const chunks: Uint8Array[] = [];
      const createHasher: HasherFactory = () => {
        created++;
        const hash = createHash("sha1");
        return {
          async update(chunk) {
            chunks.push(chunk.slice());
            hash.update(chunk);
          },
          async digest() {
            digests++;
            return new Uint8Array(hash.digest());
          },
        };
      };
      const actual = await regenerate(packs, objects, [oid], {
        memory: memory(firstCopies),
        createHasher,
      });
      expect(created).toBe(1);
      expect(digests).toBe(1);
      expect(Buffer.concat(chunks)).toEqual(Buffer.from(actual.bytes.subarray(0, -20)));
      expect(actual.bytes).toEqual(expected.bytes);
      expect(actual.result).toEqual(expected.result);
      expect(actual.result).toMatchObject({ objectCount: 1, copied: 1, rebuilt: 0 });
    },
  );
});
