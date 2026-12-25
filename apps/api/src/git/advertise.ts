import { DEFAULT_CACHE_API_CALLS } from "@fyrden/adapters-cloudflare";
import type { RepoGitStorage } from "@fyrden/adapters-cloudflare/git";
import {
  type BlockCache,
  DEFAULT_PUSH_POLICY,
  encodeRefAdvertisement,
  type LsRefsArgs,
  type Oid,
} from "@fyrden/git-core";
import { openLiveReader } from "./live-reader.js";
import { encodeLsRefs, lsRefsScope, peelCandidates, selectRefs } from "./ls-refs.js";
import { PEEL_READ_BUDGET, PeelBudgetExceeded, peelAll } from "./peel.js";
import { errPacket, RECEIVE_PACK_CAPABILITIES } from "./protocol.js";

const encoder = new TextEncoder();

/**
 * Delta-base cache for peeling: a few tag objects, never a long chain of
 * deltas. Proposed; tuned under load.
 */
const PEEL_DELTA_CACHE_BYTES = 1024 * 1024;

export interface AdvertiseDeps {
  readonly git: RepoGitStorage;
  /** The Durable Object's long-lived in-memory block tier. */
  readonly memoryBlocks: BlockCache;
  /** Most objects one response reads to peel tags; {@link PEEL_READ_BUDGET} by default. */
  readonly peelReadBudget?: number;
}

export const PEEL_BUDGET_MESSAGE =
  "too many annotated tags to peel in one ls-refs request; ask for fewer refs (ref-prefix) or without peel";

async function peeledFor(deps: AdvertiseDeps, oids: readonly Oid[]): Promise<Map<string, Oid>> {
  const { git } = deps;
  return peelAll(
    oids,
    (list) => git.commitGraph.readSync(list, "verified").map((row) => row !== undefined),
    async () => {
      const reader = await openLiveReader(deps, {
        deltaBaseCacheBytes: PEEL_DELTA_CACHE_BYTES,
        maxCacheCalls: DEFAULT_CACHE_API_CALLS,
      });
      return reader && { reader, close: () => reader.release() };
    },
    deps.peelReadBudget ?? PEEL_READ_BUDGET,
  );
}

export const lsRefsHooks: {
  /** Before the refs are read and checked against a grant. */
  beforeSnapshot?: () => Promise<void> | void;
  /** After the refs are read, before their annotated tags are peeled. */
  beforePeel?: () => Promise<void> | void;
} = {};

/**
 * The ls-refs response for the repository's current refs; null when `granted` (a job token's
 * action grant) no longer holds as the refs are read.
 */
export async function lsRefsResponse(
  deps: AdvertiseDeps,
  args: LsRefsArgs,
  granted?: () => boolean,
): Promise<Uint8Array<ArrayBuffer> | null> {
  await lsRefsHooks.beforeSnapshot?.();
  // Security: checked with no await before the refs are read.
  if (granted && !granted()) return null;
  const { refStore } = deps.git;
  const include = lsRefsScope(args.refPrefixes, refStore.head());
  const snapshot = refStore.readRefsSync(include && { include });
  let peeled: Map<string, Oid>;
  try {
    await lsRefsHooks.beforePeel?.();
    peeled = await peeledFor(deps, peelCandidates(snapshot, args));
  } catch (error) {
    if (error instanceof PeelBudgetExceeded) return errPacket(PEEL_BUDGET_MESSAGE);
    throw error;
  }
  // Peeling awaited the packs: what it read answers only while the grant still holds.
  if (granted && !granted()) return null;
  return encodeLsRefs(snapshot, args, peeled);
}

/**
 * The receive-pack ref advertisement (v0, or v1 with its `version 1` line),
 * as `git receive-pack --advertise-refs` writes it with `receive.hideRefs`
 * set to the refs pushes may not update: refs sorted by name, no HEAD, no
 * peeled lines, and `capabilities^{}` with the zero id when no ref is shown.
 */
export function receivePackAdvertisement(
  git: RepoGitStorage,
  version: 0 | 1,
): Uint8Array<ArrayBuffer> {
  const snapshot = git.refStore.readRefsSync({ exclude: DEFAULT_PUSH_POLICY.hiddenRefPrefixes });
  return encodeRefAdvertisement({
    version,
    capabilities: RECEIVE_PACK_CAPABILITIES,
    refs: selectRefs(snapshot, []).map((ref) => ({ oid: ref.oid, name: encoder.encode(ref.name) })),
  });
}
