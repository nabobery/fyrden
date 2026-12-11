/** A limit on one measured value: strictly `below`, `atMost` or `atLeast`. `source` says why. */
export type Threshold =
  | { readonly metric: string; readonly below: number; readonly source: string }
  | { readonly metric: string; readonly atMost: number; readonly source: string }
  | { readonly metric: string; readonly atLeast: number; readonly source: string };

export interface Verdict {
  readonly metric: string;
  readonly value: number | null;
  readonly limit: string;
  readonly ok: boolean;
  readonly source: string;
}

/** Checks each threshold; one whose metric was not measured fails. */
export function evaluate(
  values: Readonly<Record<string, number>>,
  thresholds: readonly Threshold[],
): Verdict[] {
  return thresholds.map((t) => {
    const value = Object.hasOwn(values, t.metric) ? (values[t.metric] as number) : null;
    const [limit, within] =
      "below" in t
        ? [`< ${t.below}`, (v: number) => v < t.below]
        : "atMost" in t
          ? [`<= ${t.atMost}`, (v: number) => v <= t.atMost]
          : [`>= ${t.atLeast}`, (v: number) => v >= t.atLeast];
    return {
      metric: t.metric,
      value,
      limit,
      ok: value !== null && within(value),
      source: t.source,
    };
  });
}
