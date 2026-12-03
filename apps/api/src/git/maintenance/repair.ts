import { createWorkersZlib } from "@fyrden/adapters-cloudflare";
import {
  ORPHAN_REAPER_DEFAULTS,
  type PackRow,
  packObjectKey,
  type RepoGitStorage,
  scheduleOrphanReaper,
  swapPacks,
} from "@fyrden/adapters-cloudflare/git";
import type { Logger } from "@fyrden/adapters-cloudflare/obs";
import {
  type BlockCache,
  createSha1Hasher,
  hashObject,
  type MemoryReservation,
  MissingObjectError,
  type ObjectType,
  type Oid,
  oidFromHex,
  oidToHex,
  PackBuilder,
  PackError,
  type PackId,
  PackIdx,
  ZlibError,
} from "@fyrden/git-core";
import { DAMAGED } from "./damage.js";
import type { MaintenancePolicy } from "./policy.js";
import { clearStop, concludeStop, NOT_REPAIRABLE, pendingStops, type Stop } from "./schedule.js";
import { BUCKET, type CallCounter, discardOutput, type LoadedPack, openReader } from "./storage.js";

/*
 * Repairs a repository maintenance stopped on damaged storage (`damage.ts`)
 * while the bytes it needs are still in R2. The stop names the objects it
 * found missing (a thin pack's delta base an earlier collection left out
 * of the live set with its completion pack, say). Each is looked up in the
 * packs whose rows still hold readable bytes but are not live (`garbage`,
 * `superseded`, `condemned`), read there, checked against its id, and
 * written whole into a new live pack; no such row is ever made live again.
 * The stopped job is then queued again, which clears the stop, and a
 * collection is scheduled (a pull import's request a stopped run took is
 * answered by it).
 *
 * The new pack joins the pack unit of the row the object was found in,
 * when that unit still has a live pack: a thin pack's completion pack is in
 * its unit, so repack and collection move the base with the deltas that
 * need it.
 *
 * A stop that names no object, or an object no such pack holds (or whose
 * bytes fail their check), stays: one error log line and a
 * `git.maintenance` point say so, and its `last_error` records it, so it is
 * neither tried nor reported again. Objects the stop names may be fewer
 * than are missing (an error shows a few); the job, queued again, stops
 * again on the next one, and the repair runs again.
 */

/**
 * Packs not live whose indexes one repair reads, newest first. Proposed:
 * with the live packs' and the objects' reads, it stays well under the
 * 1,000 internal calls an invocation allows (measured on Workers Free,
 * 2026-10-10).
 */
const MOST_SEARCHED = 100;

/** Live packs whose indexes one repair reads; past them it reads none. Proposed (the default cap is 16). */
const MOST_LIVE = 50;

/** Objects one repair writes besides those the stop names (see `completionMates`). Proposed. */
const MOST_MATES = 1_000;

const HOUR = 60 * 60_000;

const NOT_LIVE_READABLE = ["superseded", "garbage", "condemned"] as const;

export type RepairOutcome =
  /** No stop is waiting for a repair. */
  | "none"
  /** The stop is cleared (the objects it named are live now). */
  | "repaired"
  /** The stop stays; it is not tried again. */
  | "unrepairable";

export interface RepairContext {
  readonly git: RepoGitStorage;
  readonly policy: MaintenancePolicy;
  readonly log: Logger;
  readonly blocks?: BlockCache;
}

/**
 * Repairs what the stops waiting for a repair name, or records that it
 * cannot. Throws on a failure a later try may not meet (an R2 error); the
 * stops then still wait.
 */
export async function repairStops(context: RepairContext): Promise<RepairOutcome> {
  const { git, log } = context;
  const all = pendingStops(git);
  if (all.length === 0) return "none";
  // A live entry whose bytes fail their check names an object a live pack holds: a copy of a
  // missing object cannot mend it.
  const corrupt = all.filter((s) => s.lastError.includes("corrupt-source"));
  const stops = all.filter((s) => !corrupt.includes(s));
  if (corrupt.length > 0)
    giveUp(context, corrupt, "stored bytes of a live pack fail their check", []);
  if (stops.length === 0) return "unrepairable";
  const named = namedObjects(stops);
  if (named.length === 0) return giveUp(context, stops, "the stop names no missing object", []);
  const counter: CallCounter = { calls: 0 };
  const live = await liveIndexes(git, counter);
  if (live === undefined)
    return giveUp(context, stops, `the repository has over ${MOST_LIVE} live packs`, named);
  let needed: Oid[];
  try {
    needed = named.filter((oid) => !live.some((p) => p.idx.find(oid) >= 0));
    if (needed.length > 0) {
      const found = await findRetained(git, needed, counter);
      try {
        const mates = completionMates(found, needed, live);
        const objects = await readVerified(context, [...needed, ...mates], found, live, counter);
        const lost = needed.filter((oid) => !objects.has(oidToHex(oid)));
        if (objects.size > 0) await writeLive(git, [...objects.values()]);
        if (lost.length > 0) {
          const reason = `${lost.map(oidToHex).join(", ")} ${lost.length === 1 ? "is" : "are"} readable in no pack`;
          return giveUp(context, stops, reason, lost);
        }
      } finally {
        for (const pack of found.packs) pack.release();
      }
    }
  } finally {
    for (const pack of live) pack.release();
  }
  clearStop(git, stops, context.policy);
  log.info("maintenance stop cleared: damaged storage repaired", {
    jobs: stops.map((s) => s.jobId),
    objects: needed.length,
  });
  count(git, "repaired");
  return "repaired";
}

function giveUp(
  context: RepairContext,
  stops: readonly Stop[],
  reason: string,
  objects: readonly Oid[],
): RepairOutcome {
  concludeStop(context.git, stops, `${NOT_REPAIRABLE}${reason}`);
  context.log.error("maintenance stays stopped: damaged storage cannot be repaired", {
    jobs: stops.map((s) => s.jobId),
    reason,
    objects: objects.slice(0, 8).map(oidToHex),
  });
  count(context.git, "unrepairable");
  return "unrepairable";
}

function count(git: RepoGitStorage, what: "repaired" | "unrepairable"): void {
  git.context.metrics.count("git.maintenance", { job: "repair", what }, 1);
}

/** The object ids the stops' errors name, each once. */
function namedObjects(stops: readonly Stop[]): Oid[] {
  const hexes = new Set<string>();
  for (const stop of stops)
    for (const hex of stop.lastError.slice(DAMAGED.length).match(/\b[0-9a-f]{40}\b/g) ?? [])
      hexes.add(hex);
  return [...hexes].map(oidFromHex);
}

interface HeldIndex extends LoadedPack {
  readonly row: PackRow;
  release(): void;
}

/** A pack's `.idx`, under a memory reservation; undefined when its index is gone. */
async function loadIndex(
  git: RepoGitStorage,
  row: PackRow,
  counter: CallCounter,
): Promise<HeldIndex | undefined> {
  if (row.bytes === null) return undefined;
  counter.calls++;
  git.context.metrics.count("r2.class_b", { bucket: BUCKET, op: "get_idx" });
  const object = await git.bucket.get(packObjectKey(row.networkId, row.packId, "idx"));
  if (!object) return undefined;
  const reservation: MemoryReservation = await git.memory.reserve(Math.max(1, object.size));
  try {
    const idx = PackIdx.parse(new Uint8Array(await object.arrayBuffer()));
    return {
      packId: row.packId,
      networkId: row.networkId,
      bytes: row.bytes,
      idx,
      row,
      release: () => reservation.release(),
    };
  } catch {
    reservation.release();
    // An index that does not parse cannot vouch for any object: another copy may.
    return undefined;
  }
}

/** The live packs' indexes, newest first; undefined when there are too many to read. */
async function liveIndexes(
  git: RepoGitStorage,
  counter: CallCounter,
): Promise<HeldIndex[] | undefined> {
  const rows = git.registry.liveForFetch();
  if (rows.length > MOST_LIVE) return undefined;
  const held: HeldIndex[] = [];
  try {
    for (const row of rows) {
      const loaded = await loadIndex(git, row, counter);
      if (!loaded) throw new Error(`the index of live pack ${row.packId} is missing or unreadable`);
      held.push(loaded);
    }
  } catch (error) {
    for (const pack of held) pack.release();
    throw error;
  }
  return held;
}

interface Found {
  /** Per object (hex), the packs not live that hold it, the one to read first first. */
  readonly holders: ReadonlyMap<string, readonly HeldIndex[]>;
  /** Every pack in `holders`, held until released. */
  readonly packs: readonly HeldIndex[];
  add(oid: Oid, pack: HeldIndex): void;
  unitOf(pack: HeldIndex): string | null;
}

/**
 * The packs not live, with readable bytes, that hold `needed`: newest
 * first, at most `MOST_SEARCHED` read. A pack whose unit still has a live
 * pack is preferred for each object (see `unitFor`).
 */
async function findRetained(
  git: RepoGitStorage,
  needed: readonly Oid[],
  counter: CallCounter,
): Promise<Found> {
  const rows = git.context.storage.sql
    .exec<{ pack_id: string }>(
      `SELECT pack_id FROM packs WHERE state IN (${NOT_LIVE_READABLE.map(() => "?").join(", ")})
         AND bytes IS NOT NULL
       ORDER BY created_at DESC, pack_id DESC LIMIT ?`,
      ...NOT_LIVE_READABLE,
      MOST_SEARCHED,
    )
    .toArray();
  const holders = new Map<string, HeldIndex[]>();
  const packs: HeldIndex[] = [];
  try {
    for (const { pack_id } of rows) {
      const row = git.registry.get(pack_id);
      if (!row) continue;
      const loaded = await loadIndex(git, row, counter);
      if (!loaded) continue;
      const holds = needed.filter((oid) => loaded.idx.find(oid) >= 0);
      if (holds.length === 0) {
        loaded.release();
        continue;
      }
      packs.push(loaded);
      for (const oid of holds) addHolder(git, holders, oid, loaded);
    }
  } catch (error) {
    for (const pack of packs) pack.release();
    throw error;
  }
  return {
    holders,
    packs,
    add: (oid, pack) => addHolder(git, holders, oid, pack),
    unitOf: (pack) => unitFor(git, pack.row),
  };
}

function addHolder(
  git: RepoGitStorage,
  holders: Map<string, HeldIndex[]>,
  oid: Oid,
  pack: HeldIndex,
): void {
  const hex = oidToHex(oid);
  const list = holders.get(hex) ?? [];
  if (list.includes(pack)) return;
  if (unitFor(git, pack.row) !== null) list.unshift(pack);
  else list.push(pack);
  holders.set(hex, list);
}

/**
 * The other objects of the completion packs found (those whose unit still
 * has a live pack) that no live pack holds: the bases the unit's thin pack
 * may need besides the one the stop names. Copied with it, so a stop on the
 * next one does not find its only copy retired meanwhile. At most
 * `MOST_MATES`; each is added to `found.holders`.
 */
function completionMates(found: Found, needed: readonly Oid[], live: readonly HeldIndex[]): Oid[] {
  const seen = new Set(needed.map(oidToHex));
  const mates: Oid[] = [];
  for (const pack of found.packs) {
    if (pack.row.kind !== "completion" || found.unitOf(pack) === null) continue;
    for (let i = 0; i < pack.idx.count && mates.length < MOST_MATES; i++) {
      const oid = pack.idx.oidAt(i);
      const hex = oidToHex(oid);
      if (seen.has(hex) || live.some((p) => p.idx.find(oid) >= 0)) continue;
      seen.add(hex);
      mates.push(oid);
      for (const holder of found.packs) if (holder.idx.find(oid) >= 0) found.add(oid, holder);
    }
  }
  return mates;
}

/** The unit a pack's objects rejoin: its own, while one of its packs is live. */
function unitFor(git: RepoGitStorage, row: PackRow): string | null {
  if (row.unitId === null) return null;
  return git.registry.unitOf(row).some((p) => p.state === "live") ? row.unitId : null;
}

interface Repaired {
  readonly oid: Oid;
  readonly type: ObjectType;
  readonly bytes: Uint8Array;
  /**
   * The units it rejoins: each live unit a pack holding it belongs to (each
   * such unit may need it, and may be collected alone); none: no unit.
   */
  readonly unitIds: readonly string[];
}

/**
 * Reads each needed object from the packs that hold it (each first in turn
 * in a view with the live packs, which may hold a delta's base) and keeps
 * those whose bytes hash to their id. A pack whose entry cannot be read
 * (a corrupt entry, a base nowhere) does not count; any other failure is
 * thrown.
 */
async function readVerified(
  context: RepairContext,
  needed: readonly Oid[],
  found: Found,
  live: readonly HeldIndex[],
  counter: CallCounter,
): Promise<Map<string, Repaired>> {
  const { git } = context;
  const out = new Map<string, Repaired>();
  for (const oid of needed) {
    const hex = oidToHex(oid);
    for (const holder of found.holders.get(hex) ?? []) {
      const view = [holder, ...found.packs.filter((p) => p !== holder), ...live];
      const reader = await openReader(git, view, counter, context.blocks);
      let object: Awaited<ReturnType<typeof reader.readObject>>;
      try {
        object = await reader.readObject(oid);
      } catch (error) {
        if (!unreadable(error)) throw error;
        object = undefined;
      } finally {
        reader.release();
      }
      if (!object) continue;
      const id = await hashObject(() => createSha1Hasher(), object.type, object.bytes);
      if (oidToHex(id) !== hex) continue;
      const units = new Set<string>();
      for (const pack of found.holders.get(hex) ?? []) {
        const unit = unitFor(git, pack.row);
        if (unit !== null) units.add(unit);
      }
      out.set(hex, { oid, type: object.type, bytes: object.bytes, unitIds: [...units] });
      break;
    }
  }
  return out;
}

/** Whether a read failed on the stored bytes themselves (another copy may still read). */
function unreadable(error: unknown): boolean {
  return (
    error instanceof PackError || error instanceof ZlibError || error instanceof MissingObjectError
  );
}

/**
 * Writes the objects whole into new packs, one per unit they rejoin, and
 * makes them live in one swap. A pack begun and not made live is
 * discarded.
 */
async function writeLive(git: RepoGitStorage, objects: readonly Repaired[]): Promise<void> {
  const byUnit = new Map<string | null, Repaired[]>();
  for (const object of objects) {
    for (const unitId of object.unitIds.length > 0 ? object.unitIds : [null]) {
      const list = byUnit.get(unitId) ?? [];
      list.push(object);
      byUnit.set(unitId, list);
    }
  }
  const written: PackId[] = [];
  try {
    for (const [unitId, group] of byUnit) written.push(await writePack(git, unitId, group));
    const swapped = swapPacks(git, {
      remove: [],
      live: written,
      respectLeases: false,
      waitForIndexing: false,
    });
    if (!swapped.ok) throw new Error(`repair packs could not go live: ${swapped.reason}`);
  } catch (error) {
    // Should deleting an output's bytes fail, the orphan reaper removes discarded packs later.
    scheduleOrphanReaper(git.jobs, git.context.now() + ORPHAN_REAPER_DEFAULTS.ttlMs + HOUR);
    for (const packId of written) await discardOutput(git, packId).catch(() => {});
    throw error;
  }
}

/**
 * One pack of whole objects (kind `gc`: a maintenance output, which the
 * retire job removes if it is left unfinished), `indexing` with its
 * `.idx` stored when this returns.
 */
async function writePack(
  git: RepoGitStorage,
  unitId: string | null,
  objects: readonly Repaired[],
): Promise<PackId> {
  const writer =
    unitId === null
      ? git.packStore.beginObject("gc")
      : git.packStore.beginUnitPack({ kind: "gc", unitId });
  let finished = false;
  try {
    const builder = await PackBuilder.start(objects.length, {
      sink: writer,
      zlib: createWorkersZlib(),
      memory: git.memory,
    });
    try {
      for (const object of objects) await builder.addObject(object.type, object.bytes, object.oid);
      const pack = await builder.finish();
      try {
        const info = await writer.finish();
        finished = true;
        git.context.metrics.count("r2.class_a", { bucket: BUCKET, op: "put_idx" });
        await git.bucket.put(
          packObjectKey(
            git.registry.get(info.packId)?.networkId ?? git.networkId(),
            info.packId,
            "idx",
          ),
          pack.idx.bytes,
        );
        git.registry.transition(info.packId, ["indexing"], "indexing", {
          objectCount: objects.length,
          trailerSha: new Uint8Array(pack.checksum).buffer,
        });
        return info.packId;
      } finally {
        pack.release();
      }
    } finally {
      builder.release();
    }
  } catch (error) {
    scheduleOrphanReaper(git.jobs, git.context.now() + ORPHAN_REAPER_DEFAULTS.ttlMs + HOUR);
    if (!finished) await writer.abort().catch(() => {});
    else await discardOutput(git, writer.packId).catch(() => {});
    throw error;
  }
}
