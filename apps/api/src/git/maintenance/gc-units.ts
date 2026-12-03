import type { RepoGitStorage } from "@fyrden/adapters-cloudflare/git";
import type { PackId } from "@fyrden/git-core";

/**
 * The pack units (a thin pack and its completion pack, whose deltas name
 * bases only the unit may hold) among a collection's sources: each included
 * source of a unit, by index, to the indexes of its unit's included sources.
 */
export function sourceUnits(
  git: RepoGitStorage,
  sources: readonly { readonly id: PackId }[],
  include: (index: number) => boolean,
): Map<number, readonly number[]> {
  const byUnit = new Map<string, number[]>();
  sources.forEach((source, i) => {
    if (!include(i)) return;
    const unitId = git.registry.get(source.id)?.unitId;
    if (unitId) byUnit.set(unitId, [...(byUnit.get(unitId) ?? []), i]);
  });
  const units = new Map<number, readonly number[]>();
  for (const unit of byUnit.values()) for (const i of unit) units.set(i, unit);
  return units;
}
