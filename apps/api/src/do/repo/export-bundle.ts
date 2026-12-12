import type { RepoGitStorage } from "@fyrden/adapters-cloudflare/git";
import { type ExportHeadState, type BundleRef as PlannedRef, planBundleRefs } from "@fyrden/domain";
import {
  type BlockCache,
  checkCommitTips,
  DEFAULT_FETCH_PLAN_LIMITS,
  decodePackHeader,
  encodeBundleHeader,
  type FetchArgs,
  fetchPlanMemoryBytes,
  type Oid,
  oidFromHex,
  oidToHex,
  PACK_HEADER_BYTES,
  packBuilderPeakBytes,
} from "@fyrden/git-core";
import { planFetchInRepo } from "../../git/fetch/plan.js";
import type { FetchPlanReply, StoredRange, WirePart } from "../../git/fetch/wire.js";
import { openLiveReader } from "../../git/live-reader.js";
import { assetKey } from "./release-assets.js";

/*
 * What an organization export reads of a repository while its fence holds
 * the repository still: the bundle its refs and its entities' objects
 * make, and the objects of its release assets. The bundle's pack is
 * planned as a full clone of every ref and every object the entities
 * name, so it is self-contained: a verbatim copy of the live packs when
 * every one holds only this repository's objects, otherwise a pack
 * regenerated from what the refs reach (never the fork network's other
 * objects). The pack's stored objects stay read-leased for the exporter,
 * which copies them after the seal.
 */

/** Proposed. Tests may replace it. */
export interface ExportBundlePolicy {
  /**
   * The most a regenerated pack (the fallback when the live packs cannot be
   * sent as they are) may need at its peak, by `packBuilderPeakBytes` over
   * the live packs' objects; past it the export is refused. Absent: the
   * repository's operation memory pool.
   */
  readonly fallbackMemoryBytes?: number;
}

export interface ExportBundleRequest {
  readonly exportId: string;
  /** Objects the entities require (hex), each sorted. */
  readonly mustHave: readonly string[];
  readonly historical: readonly string[];
  /** Current pull request heads, which must be commits. */
  readonly currentHeads: readonly string[];
}

/** The pack: a run of stored pack bytes, or several stored packs joined into one (new header and trailer). */
export type ExportPackPart =
  | ({ readonly kind: "stored" } & StoredRange)
  | Extract<WirePart, { kind: "stitched" }>;

export interface PlannedBundle {
  readonly state: "bundle" | "empty";
  readonly head: ExportHeadState;
  readonly prefix: string;
  /** Round-tripped refs in the header (`HEAD` and synthetic refs aside). */
  readonly refs: number;
  /** The header's refs, in order: `HEAD` when held, the refs, the synthetic refs. */
  readonly header: readonly PlannedRef[];
  /** Historical objects already gone. */
  readonly missing: readonly string[];
  /** The bundle's header bytes; empty for an empty repository. */
  readonly headerBytes: Uint8Array;
  readonly pack: {
    readonly parts: readonly ExportPackPart[];
    readonly length: number;
    readonly objectCount: number;
    /** The read lease on the stored objects the parts name; renewed and released by the exporter. */
    readonly leaseId: string | null;
  } | null;
}

export type ExportBundleAnswer =
  | { readonly ok: true; readonly bundle: PlannedBundle }
  /** The export's fence no longer stands (or the refs moved while planning): its capture is void. */
  | { readonly ok: false; readonly code: "not_fenced" }
  /** A current pull request head is an object other than a commit. */
  | { readonly ok: false; readonly code: "head_not_commit"; readonly oids: readonly string[] }
  /** An object the entities require (a current head or base, a published release's) is gone. */
  | {
      readonly ok: false;
      readonly code: "required_object_missing";
      readonly oids: readonly string[];
    }
  /** The regenerated pack's peak memory would pass the policy's bound. */
  | {
      readonly ok: false;
      readonly code: "bundle_too_large";
      readonly neededBytes: number;
      readonly limitBytes: number;
    }
  /** The fetch planner refused the clone. */
  | { readonly ok: false; readonly code: "bundle_refused"; readonly message: string };

export interface ExportBundleDeps {
  readonly git: RepoGitStorage;
  readonly memoryBlocks: BlockCache;
  readonly repoId: string;
  /** Whether export `exportId`'s fence stands now. */
  readonly fenced: (exportId: string) => boolean;
  /** What published releases keep alive (their tag objects and commits), whichever refs still name them. */
  readonly releaseRoots: () => readonly Oid[];
  readonly policy: ExportBundlePolicy;
}

const DELTA_CACHE_BYTES = 4 * 1024 * 1024;
const CACHE_CALLS = 40;

/** The bundle export `exportId` gets, planned while its fence stands. */
export async function planExportBundle(
  deps: ExportBundleDeps,
  request: ExportBundleRequest,
): Promise<ExportBundleAnswer> {
  const { git } = deps;
  if (!deps.fenced(request.exportId)) return { ok: false, code: "not_fenced" };
  const before = git.refStore.state().version;
  const reader = await openLiveReader(
    { git, memoryBlocks: deps.memoryBlocks },
    { deltaBaseCacheBytes: DELTA_CACHE_BYTES, maxCacheCalls: CACHE_CALLS },
  );
  let held: Set<string>;
  try {
    const typeOf = async (oid: Oid) => (reader ? (await reader.readHeader(oid))?.type : undefined);
    const findings = await checkCommitTips(request.currentHeads.map(oidFromHex), typeOf);
    const notCommits = findings.filter((f) => f.code === "not-commit").map((f) => oidToHex(f.oid));
    if (notCommits.length > 0) return { ok: false, code: "head_not_commit", oids: notCommits };
    held = await heldObjects(git, reader, deps.releaseRoots(), [
      ...request.mustHave,
      ...request.historical,
    ]);
  } finally {
    reader?.release();
  }
  const refs = git.refStore.readRefsSync();
  const planned = planBundleRefs({
    storedRefs: [...refs.refs].map(([name, oid]) => ({ name, oid: oidToHex(oid) })),
    defaultBranch: refs.head,
    mustHave: request.mustHave,
    historical: request.historical,
    holds: (oid) => held.has(oid),
  });
  if (!planned.ok) return { ok: false, code: "required_object_missing", oids: planned.oids };
  const summary = {
    state: planned.state,
    head: planned.head,
    prefix: planned.prefix,
    refs: planned.refs.length,
    header: planned.header,
    missing: planned.missing,
  };
  if (planned.state === "empty")
    return { ok: true, bundle: { ...summary, headerBytes: new Uint8Array(), pack: null } };

  const tooLarge = fallbackRefusal(deps);
  if (tooLarge) return tooLarge;
  const wants = [...new Set(planned.header.map((r) => r.oid))].map(oidFromHex);
  const roots = new Set(deps.releaseRoots().map(oidToHex));
  const reply = await planFetchInRepo(
    { git, memoryBlocks: deps.memoryBlocks, ownedAsGranted: () => true },
    {
      repoId: deps.repoId,
      args: cloneArgs(wants),
      plan: "paid",
      holder: `export:${request.exportId}`.slice(0, 100),
      extraTips: planned.synthetic.map((r) => r.oid),
      extraRoots: planned.synthetic.map((r) => r.oid).filter((oid) => roots.has(oid)),
    },
  );
  if (!reply.ok) return { ok: false, code: "bundle_refused", message: reply.message };
  const leaseId = reply.lease?.leaseId ?? null;
  if (git.refStore.state().version !== before || !deps.fenced(request.exportId)) {
    if (leaseId !== null) git.leases.release(leaseId);
    return { ok: false, code: "not_fenced" };
  }
  try {
    const parts = packParts(reply);
    const length = parts.reduce((n, p) => n + p.length, 0);
    return {
      ok: true,
      bundle: {
        ...summary,
        headerBytes: encodeBundleHeader({
          version: 2,
          prerequisites: [],
          references: planned.header.map((r) => ({ name: r.name, oid: oidFromHex(r.oid) })),
        }),
        pack: { parts, length, objectCount: await objectCount(git, parts), leaseId },
      },
    };
  } catch (error) {
    if (leaseId !== null) git.leases.release(leaseId);
    throw error;
  }
}

/** Of `oids`, those the repository holds and a clone may name: ref tips, release roots, or commits it verified. */
async function heldObjects(
  git: RepoGitStorage,
  reader: Awaited<ReturnType<typeof openLiveReader>>,
  releaseRoots: readonly Oid[],
  oids: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(oids)];
  const tips = new Set(
    [...git.refStore.readRefsSync().refs.values(), ...releaseRoots].map(oidToHex),
  );
  const rows = await git.commitGraph.read(unique.map(oidFromHex), "verified");
  const held = new Set<string>();
  for (const [i, oid] of unique.entries()) {
    if (!tips.has(oid) && rows[i] === undefined) continue;
    if (reader && (await reader.has(oidFromHex(oid)))) held.add(oid);
  }
  return held;
}

/**
 * The fallback's refusal: when the live packs cannot be copied as they are
 * (one holds objects outside this repository's closure, or there are more
 * than a verbatim plan stitches), the pack is regenerated, and its peak
 * memory is bounded first.
 */
function fallbackRefusal(deps: ExportBundleDeps): ExportBundleAnswer | undefined {
  const live = deps.git.registry.liveForFetch();
  const verbatim =
    live.length <= DEFAULT_FETCH_PLAN_LIMITS.maxVerbatimPacks && live.every((p) => p.allReachable);
  if (verbatim) return undefined;
  const objects = live.reduce((n, p) => n + (p.objectCount ?? 0), 0);
  const neededBytes = packBuilderPeakBytes(objects, 0) + fetchPlanMemoryBytes();
  const limitBytes = deps.policy.fallbackMemoryBytes ?? deps.git.memory.stats().totalBytes;
  return neededBytes > limitBytes
    ? { ok: false, code: "bundle_too_large", neededBytes, limitBytes }
    : undefined;
}

function cloneArgs(wants: readonly Oid[]): FetchArgs {
  return {
    wants,
    haves: [],
    done: true,
    thinPack: false,
    noProgress: true,
    includeTag: false,
    ofsDelta: true,
    shallow: [],
    deepen: undefined,
    deepenRelative: false,
    deepenSince: undefined,
    deepenNot: [],
  };
}

/** The reply's pack bytes: its protocol lines (the section header, the flush) left out. */
function packParts(reply: Extract<FetchPlanReply, { ok: true }>): ExportPackPart[] {
  const parts: ExportPackPart[] = [];
  for (const part of reply.parts) {
    if (part.kind === "bytes") continue;
    if (part.kind === "stored") {
      if (part.framed) throw new Error("an export's pack must not be side-band framed");
      parts.push({ kind: "stored", key: part.key, offset: part.offset, length: part.length });
    } else parts.push(part);
  }
  if (parts.length !== 1) throw new Error(`a clone's pack came in ${parts.length} parts`);
  return parts;
}

/** The objects in the pack: a stitched pack's plan says; a stored one's header is read. */
async function objectCount(git: RepoGitStorage, parts: readonly ExportPackPart[]): Promise<number> {
  const [part] = parts as [ExportPackPart];
  if (part.kind === "stitched") return part.objectCount;
  return decodePackHeader(await readRange(git, part.key, part.offset, PACK_HEADER_BYTES))
    .objectCount;
}

async function readRange(git: RepoGitStorage, key: string, offset: number, length: number) {
  git.context.metrics.count("r2.class_b", { bucket: "fyrden-git", op: "get_range" });
  const object = await git.bucket.get(key, { range: { offset, length } });
  if (!object) throw new Error("a planned pack's bytes are missing");
  return new Uint8Array(await object.arrayBuffer());
}

/** A release asset's stored object, for the export copying it. */
export interface ExportAssetObject {
  readonly id: number;
  readonly key: string;
  readonly bytes: number;
}

/** The stored objects of assets `ids` this repository has (each under its own key). */
export function exportAssetObjects(
  repoId: string,
  get: (id: number) => { readonly objectId: string; readonly bytes: number } | undefined,
  ids: readonly number[],
): ExportAssetObject[] {
  const found: ExportAssetObject[] = [];
  for (const id of ids) {
    const asset = get(id);
    if (asset) found.push({ id, key: assetKey(repoId, asset.objectId), bytes: asset.bytes });
  }
  return found;
}
