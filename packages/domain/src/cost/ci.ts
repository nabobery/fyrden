import type { UsageBasis, UsageRecord } from "./attribution.js";
import { COST_RESOURCES, checkUnits, type Usage } from "./resources.js";

/** Resource units one settled CI minute uses; records made from it carry its `basis`. */
export interface CiMinuteProfile {
  readonly basis: UsageBasis;
  readonly perMinute: Usage;
}

export interface SettledCiMinutes {
  readonly account: string;
  readonly agent: string | null;
  readonly minutes: number;
}

/** Usage records for an account's settled CI minutes, charged to that account. */
export function ciMinuteUsage(settled: SettledCiMinutes, profile: CiMinuteProfile): UsageRecord[] {
  checkUnits(settled.minutes, "ci minutes");
  const records: UsageRecord[] = [];
  for (const resource of COST_RESOURCES) {
    const perMinute = profile.perMinute[resource] ?? 0;
    checkUnits(perMinute, resource);
    if (perMinute === 0) continue;
    const units = settled.minutes * perMinute;
    checkUnits(units, resource);
    records.push({
      resource,
      units,
      source: { kind: "account", account: settled.account, agent: settled.agent },
      basis: profile.basis,
    });
  }
  return records;
}
