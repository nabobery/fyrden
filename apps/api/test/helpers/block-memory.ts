import { isolateBlockCache } from "@fyrden/adapters-cloudflare";
import { DO_MEMORY, newPackId } from "@fyrden/adapters-cloudflare/git";
import { BLOCK_SIZE } from "@fyrden/git-core";
import { uniqueId } from "@fyrden/testing";

/** Replaces every pack block the isolate holds in memory with blocks of another network. */
export async function fillBlockMemory(): Promise<void> {
  const scope = uniqueId("net");
  const pack = newPackId(Date.now());
  const oneSweep = DO_MEMORY.blockCacheBytes / BLOCK_SIZE;
  for (let i = 0; i < 2 * oneSweep; i++)
    await isolateBlockCache.put(scope, pack, i, new Uint8Array(BLOCK_SIZE));
}
