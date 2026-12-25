import { createDigestStreamHasher, createWorkersZlib } from "@fyrden/adapters-cloudflare";
import {
  DEFAULT_PART_BYTES,
  MemoryWaitTimeoutError,
  type OperationMemory,
  type PackRow,
  packObjectKey,
  type RepoGitStorage,
} from "@fyrden/adapters-cloudflare/git";
import { createLogger } from "@fyrden/adapters-cloudflare/obs";
import {
  type BlockCache,
  createReadStats,
  type FetchPlan,
  type FetchResponsePart,
  fetchPlanMemoryBytes,
  type MaterialisedPackStore,
  type MemoryReservation,
  oidFromHex,
  type PackId,
  PackIdx,
  type PackStore,
  planFetch,
  RegenerationTooLargeError,
  UploadPackError,
  type VerbatimCandidate,
  type ViewPack,
} from "@fyrden/git-core";
import { openRequestBlockCache, type PackBlockStats } from "../cache/pack-blocks.js";
import { idxBytesAtMost } from "../pack-view.js";
import type { FetchPlanReply, FetchPlanRequest, WirePart, WorkersPlan } from "./wire.js";

/**
 * Read leases on the packs a response streams from. The Worker renews them
 * while it streams and releases them at the end; a lease that is not
 * renewed expires, so a Worker that dies cannot pin a pack. Proposed;
 * tuned under load.
 */
export const FETCH_LEASE_TTL_MS = 10 * 60 * 1000;

/**
 * Cache API calls one plan may make for pack blocks. Free allows 50 per
 * request, shared with outbound fetches; Paid allows 1,000 (verified,
 * developers.cloudflare.com/workers/platform/limits/). Proposed.
 */
const CACHE_API_CALLS: Record<WorkersPlan, number> = { free: 40, paid: 500 };

export interface FetchPlanDeps {
  readonly git: RepoGitStorage;
  /** The object's long-lived in-memory block tier. */
  readonly memoryBlocks: BlockCache;
  /** Whether the repository is still owned as `grant` says (`FetchPlanRequest.grant`). */
  readonly ownedAsGranted: (grant: NonNullable<FetchPlanRequest["grant"]>) => boolean;
  /**
   * How many times the repository's visibility changed, while it is public
   * now; null while it is not (`FetchPlanRequest.publicGen`). Without it, never public.
   */
  readonly publicGeneration?: () => number | null;
}

export const fetchPlanHooks: {
  /** After the plan's memory is granted, before it reads the refs and packs. */
  beforeSnapshot?: () => Promise<void> | void;
  /** After the refs and packs are read, before negotiation reads the commit graph. */
  afterSnapshot?: () => Promise<void> | void;
} = {};

interface Counters {
  r2: number;
  cacheApi: number;
}

/**
 * Plans one protocol v2 `fetch` inside the repository object: validates wants against the current refs, negotiates over the
 * verified commit graph, and returns the response as small literal
 * buffers plus references to stored bytes, which the Worker streams. Any
 * pack it has to build (a regenerated pack, or a side-band framed copy on
 * Free) is written to R2 before it returns; pack bytes never travel in the
 * reply. The live packs are leased while planning, and the stored objects
 * the reply names stay leased for the Worker until it releases them. The
 * plan first waits for its share of the object's memory, holding nothing:
 * plans that each held part of the pool could otherwise wait on one
 * another for the rest. The share covers the live packs' indexes, which
 * the plan reads whole, as far as their sizes are known.
 */
export async function planFetchInRepo(
  deps: FetchPlanDeps,
  request: FetchPlanRequest,
): Promise<FetchPlanReply> {
  const { git } = deps;
  let indexes = 0;
  for (const row of git.registry.liveForFetch())
    indexes += idxBytesAtMost(row.objectCount, row.bytes ?? 0) ?? 0;
  const share = Math.min(fetchPlanMemoryBytes() + indexes, git.memory.stats().totalBytes);
  const memory = await git.memory.begin(share, { consumer: "fetch_plan" });
  try {
    await fetchPlanHooks.beforeSnapshot?.();
    return await plan(deps, request, memory);
  } finally {
    memory.release();
  }
}

async function plan(
  deps: FetchPlanDeps,
  request: FetchPlanRequest,
  memory: OperationMemory,
): Promise<FetchPlanReply> {
  const { git } = deps;
  const calls: Counters = { r2: 0, cacheApi: 0 };
  const notFound = { ok: false, message: "Repository not found.", calls, notFound: true } as const;
  const admitted = request.publicGen;
  // Negotiation reads the live commit graph: whatever it answers is returned only while the
  // repository stayed public throughout since it was let in, never across a change and back.
  const stayedPublic = () =>
    admitted === undefined || (deps.publicGeneration?.() ?? null) === admitted;
  // Security: checked with no await before the refs and packs are read, so a transfer that lands
  // while the plan waits (and a push of the new owner after it) is never served under a grant.
  if ((request.grant && !deps.ownedAsGranted(request.grant)) || !stayedPublic()) return notFound;
  // The live packs and the refs, read together before any await, so the
  // refs never name objects outside the view.
  const live = git.registry.liveForFetch();
  const refs = git.refStore.readRefsSync();
  const holder = `fetch:${request.holder.slice(0, 100)}`;
  const planning =
    live.length > 0
      ? git.leases.grant(
          "read",
          live.map((p) => p.packId),
          holder,
          FETCH_LEASE_TTL_MS,
        )
      : undefined;
  if (planning && !planning.ok) return { ok: false, message: changedMessage, calls };

  const reservations: MemoryReservation[] = [];
  // Pack blocks are cached per network: this repository's network only,
  // reached only after the Worker authorized the request on it.
  const scope = git.networkId();
  try {
    await fetchPlanHooks.afterSnapshot?.();
  } catch (error) {
    if (planning?.ok) git.leases.release(planning.leaseId);
    throw error;
  }
  const blocks = await openRequestBlockCache(deps.memoryBlocks, {
    scope,
    maxCalls: CACHE_API_CALLS[request.plan],
  });
  const blockStats: { -readonly [K in keyof PackBlockStats]: PackBlockStats[K] } = blocks.stats();
  try {
    const { view, candidates } = await fetchView(git, live, calls, memory, reservations);
    let plan: FetchPlan;
    try {
      plan = await planFetch(
        {
          refs,
          ...(request.extraTips && { extraTips: request.extraTips.map(oidFromHex) }),
          ...(request.extraRoots && { extraRoots: request.extraRoots.map(oidFromHex) }),
          commitGraph: git.commitGraph,
          view: { scope, packs: view },
          packStore: countingStore(git.packStore, calls),
          zlib: createWorkersZlib(),
          createHasher: createDigestStreamHasher,
          memory,
          blockCache: blocks.cache,
          verbatim: candidates,
          materialised: countingMaterialised(git.fetchObjects, calls),
          cacheIdentity: {
            repoId: request.repoId,
            // Live packs change only with a ref-store commit, which bumps
            // the ref version, so the ref version also versions the registry.
            registryVersion: refs.version,
          },
        },
        request.args,
        {
          framing: request.plan === "paid" ? "transport" : "stored",
          stats: createReadStats(),
          ...(request.regenerationPeakBytes !== undefined && {
            regenerationPeakBytes: request.regenerationPeakBytes,
          }),
        },
      );
    } catch (error) {
      if (!stayedPublic()) return { ...notFound, blocks: blockStats };
      if (error instanceof RegenerationTooLargeError) {
        const { neededBytes, limitBytes } = error;
        const tooLarge = { neededBytes, limitBytes };
        return { ok: false, message: error.message, calls, blocks: blockStats, tooLarge };
      }
      if (error instanceof UploadPackError) {
        return { ok: false, message: error.message, calls, blocks: blockStats };
      }
      throw error;
    }
    if (!stayedPublic()) return { ...notFound, blocks: blockStats };

    let lease: { leaseId: string; expiresAt: number } | undefined;
    if (plan.leasePacks.length > 0) {
      const granted = git.leases.grant("read", plan.leasePacks, holder, FETCH_LEASE_TTL_MS);
      if (!granted.ok) return { ok: false, message: changedMessage, calls, blocks: blockStats };
      lease = { leaseId: granted.leaseId, expiresAt: granted.expiresAt };
    }
    const parts = plan.parts.map((part) => wirePart(git, part));
    const pack = plan.pack;
    return {
      ok: true,
      parts,
      kind: pack ? (request.args.haves.length > 0 ? "fetch" : "clone") : "negotiate",
      pack: pack?.kind ?? "none",
      cached: pack?.cached ?? false,
      ...(lease ? { lease } : {}),
      calls,
      blocks: blockStats,
    };
  } finally {
    for (const reservation of reservations) reservation.release();
    if (planning?.ok) git.leases.release(planning.leaseId);
    // The replies above hold these objects; fill them with the final counts.
    Object.assign(blockStats, blocks.stats());
    calls.cacheApi += blockStats.sharedCalls;
  }
}

/**
 * `planFetchInRepo` for the object's RPC method: any failure other than a
 * refusal is logged here and answered with a generic `ERR`, so the error
 * never crosses the RPC boundary and the client always gets a message. A
 * plan that waited too long for memory says the repository is busy.
 */
export async function answerFetchPlan(
  deps: FetchPlanDeps,
  request: FetchPlanRequest,
): Promise<FetchPlanReply> {
  try {
    return await planFetchInRepo(deps, request);
  } catch (error) {
    const timedOut = error instanceof MemoryWaitTimeoutError;
    const log = createLogger({ do: "RepoDO" });
    if (timedOut) log.warn("fetch plan waited too long for memory", { error });
    else log.error("fetch plan failed", { error });
    const calls = { r2: 0, cacheApi: 0 };
    // Read only because it was public, and not public at that count now: as for a missing one.
    if (
      request.publicGen !== undefined &&
      (deps.publicGeneration?.() ?? null) !== request.publicGen
    )
      return { ok: false, message: "Repository not found.", calls, notFound: true };
    return {
      ok: false,
      message:
        error instanceof MemoryWaitTimeoutError
          ? `upload-pack: ${error.message}`
          : "upload-pack: the server could not plan this fetch",
      calls,
    };
  }
}

const changedMessage =
  "upload-pack: the repository's packs changed while this fetch was planned; try again";

/**
 * The live packs as a reader view, newest first. Whole indexes stay under
 * an operation reservation until the plan returns, even on a cache hit.
 * Small indexes share the repository's bounded cache; larger indexes are
 * read once per plan (regeneration looks up every object it sends).
 */
async function fetchView(
  git: RepoGitStorage,
  live: readonly (PackRow & { allReachable: boolean })[],
  calls: Counters,
  memory: OperationMemory,
  reservations: MemoryReservation[],
): Promise<{ view: ViewPack[]; candidates: VerbatimCandidate[] }> {
  const view: ViewPack[] = [];
  const candidates: VerbatimCandidate[] = [];
  for (const row of live) {
    if (row.bytes === null) throw new Error(`live pack ${row.packId} has no length`);
    let loading: Promise<PackIdx | undefined> | undefined;
    let index: PackIdx | undefined;
    const load = async (tryOnly: boolean) => {
      loading ??= loadIdx(git, row, calls, memory, reservations, tryOnly);
      const pending = loading;
      const found = await pending;
      if (found) index = found;
      else if (loading === pending) loading = undefined;
      return found;
    };
    const loadRequired = async (): Promise<PackIdx> => {
      for (;;) {
        const found = await load(false);
        if (found) return found;
      }
    };
    const idx = () => index ?? loadRequired();
    const objectCount = row.objectCount ?? (await idx()).count;
    view.push({
      packId: row.packId,
      bytes: row.bytes,
      idx: {
        get count() {
          return index?.count;
        },
        tryLoad: () => (index ? true : load(true).then((found) => found !== undefined)),
        lookup: async (oid, at) => (await idx()).lookup(oid, at),
        crc32At: async (position) => (await idx()).crc32At(position),
      },
      ...(row.unitId === null ? {} : { unitId: row.unitId }),
    });
    candidates.push({
      packId: row.packId,
      objectCount,
      allReachable: row.allReachable,
      oidTable: async () => (await idx()).oidTable(),
    });
  }
  return { view, candidates };
}

async function loadIdx(
  git: RepoGitStorage,
  row: PackRow,
  calls: Counters,
  memory: OperationMemory,
  reservations: MemoryReservation[],
  tryOnly: boolean,
): Promise<PackIdx | undefined> {
  const bound = idxBytesAtMost(row.objectCount, row.bytes ?? 0);
  let reservation: MemoryReservation | undefined;
  if (bound !== undefined) {
    reservation = await reserveIndex(memory, bound, tryOnly);
    if (!reservation) return undefined;
    reservations.push(reservation);
  }

  const cache = git.packIndexes;
  const cacheable = bound !== undefined && bound <= cache.maxWholeBytes;
  if (cacheable) {
    const held = cache.get(row.packId);
    if (held instanceof PackIdx) {
      if (held.byteLength > bound)
        throw new Error(`the index of pack ${row.packId} exceeds its recorded size bound`);
      return held;
    }
  }

  calls.r2++;
  git.context.metrics.count("r2.class_b", { bucket: "fyrden-git", op: "get_idx" });
  const object = await git.bucket.get(packObjectKey(row.networkId, row.packId, "idx"));
  if (!object) throw new Error(`the index of pack ${row.packId} is missing`);
  try {
    if (!reservation) {
      reservation = await reserveIndex(memory, Math.max(1, object.size), tryOnly);
      if (!reservation) return undefined;
      reservations.push(reservation);
    }
    if (object.size > reservation.bytes)
      throw new Error(`the index of pack ${row.packId} exceeds its recorded size bound`);
    const idx = PackIdx.parse(new Uint8Array(await object.arrayBuffer()));
    if (cacheable) await cache.load(row.packId, bound, async () => idx).catch(() => {});
    return idx;
  } finally {
    if (!object.bodyUsed) await object.body.cancel().catch(() => {});
  }
}

async function reserveIndex(memory: OperationMemory, bytes: number, tryOnly: boolean) {
  if (!tryOnly) return memory.reserve(bytes);
  try {
    // A speculative load stays charged through fallback. Keep it in the
    // fetch's share so releasing its planning tables restores the pool.
    return memory.tryReserveWithinShare(bytes);
  } catch (error) {
    if (error instanceof RangeError && Number.isSafeInteger(bytes) && bytes > 0) return undefined;
    throw error;
  }
}

function countingStore(store: PackStore, calls: Counters): Pick<PackStore, "openRange"> {
  return {
    openRange(packId, offset, length) {
      if (length > 0) calls.r2++;
      return store.openRange(packId, offset, length);
    },
  };
}

/** Counts the R2 calls of materialised writes: one PUT, or a multipart upload. */
function countingMaterialised(
  store: MaterialisedPackStore,
  calls: Counters,
): MaterialisedPackStore {
  return {
    find: (key) => store.find(key),
    begin(key) {
      const writer = store.begin(key);
      return {
        packId: writer.packId,
        write: (chunk) => writer.write(chunk),
        async finish() {
          const info = await writer.finish();
          calls.r2 +=
            info.bytes <= DEFAULT_PART_BYTES ? 1 : 2 + Math.ceil(info.bytes / DEFAULT_PART_BYTES);
          return info;
        },
        abort: () => writer.abort(),
      };
    },
  };
}

function keyOf(git: RepoGitStorage, packId: PackId): string {
  const row = git.registry.get(packId);
  if (!row) throw new Error(`pack ${packId} is not registered`);
  return row.r2Key;
}

function wirePart(git: RepoGitStorage, part: FetchResponsePart): WirePart {
  if (part.kind === "bytes") return part;
  if (part.kind === "pack") {
    return {
      kind: "stored",
      key: keyOf(git, part.packId),
      offset: part.offset,
      length: part.length,
      framed: part.framed,
    };
  }
  const { plan } = part;
  return {
    kind: "stitched",
    header: plan.header,
    segments: plan.segments.map((s) => ({
      packId: s.packId,
      key: keyOf(git, s.packId),
      offset: s.offset,
      length: s.length,
    })),
    length: plan.length,
    objectCount: plan.objectCount,
  };
}
