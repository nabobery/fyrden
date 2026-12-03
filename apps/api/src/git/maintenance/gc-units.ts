import type { RepoGitStorage } from "@fyrden/adapters-cloudflare/git";
import type { BitSet, PackId } from "@fyrden/git-core";

type Source = { readonly id: PackId; readonly garbage: boolean; readonly borrowed?: boolean };

/**
 * The pack units (a thin pack and its completion pack, whose deltas name
 * bases only the unit may hold) among a collection's sources: each source of
 * a unit, by index, to the indexes of its unit's sources.
 */
export function sourceUnits(
  git: RepoGitStorage,
  sources: readonly Source[],
): Map<number, readonly number[]> {
  const byUnit = new Map<string, number[]>();
  sources.forEach((source, i) => {
    const unitId = git.registry.get(source.id)?.unitId;
    if (unitId) byUnit.set(unitId, [...(byUnit.get(unitId) ?? []), i]);
  });
  const units = new Map<number, readonly number[]>();
  for (const unit of byUnit.values()) for (const i of unit) units.set(i, unit);
  return units;
}

/**
 * The units with a borrowed pack among a collection's sources (live or in
 * garbage): a pull import can leave a unit with one pack of each origin.
 * Collection never splits such a unit, and repack and tail merge, which
 * rewrite only own packs, never take one: rewriting its own pack alone
 * would separate the unit.
 */
export function unitsWithBorrowedPacks(git: RepoGitStorage): Set<string> {
  return new Set(
    git.context.storage.sql
      .exec<{ unit_id: string }>(
        `SELECT DISTINCT unit_id FROM packs
         WHERE origin = 'borrowed' AND unit_id IS NOT NULL AND state IN ('live', 'garbage')`,
      )
      .toArray()
      .map((r) => r.unit_id),
  );
}

/** Whether any of `packIds` belongs to a unit with a borrowed pack (see `unitsWithBorrowedPacks`). */
export function inUnitWithBorrowedPack(git: RepoGitStorage, packIds: readonly PackId[]): boolean {
  const units = unitsWithBorrowedPacks(git);
  return (
    units.size > 0 &&
    packIds.some((id) => {
      const unitId = git.registry.get(id)?.unitId;
      return unitId !== null && unitId !== undefined && units.has(unitId);
    })
  );
}

/**
 * Whether a planned split keeps every unit whole: a split unit has no
 * borrowed pack, all of its live packs are split, and each is a source of
 * the `gc` output while anything in the unit is marked (the rewrite reads
 * delta bases only from its sources).
 */
export function splitsUnitsWhole(
  units: ReadonlyMap<number, readonly number[]>,
  sources: readonly Source[],
  bits: readonly BitSet[],
  splitSources: readonly number[],
  gcSources: readonly number[],
): boolean {
  return splitSources.every((i) => {
    const unit = units.get(i) ?? [i];
    if (unit.some((j) => sources[j]?.borrowed)) return false;
    if (unit.some((j) => !sources[j]?.garbage && !splitSources.includes(j))) return false;
    return !unit.some((j) => (bits[j] as BitSet).count() > 0) || gcSources.includes(i);
  });
}
