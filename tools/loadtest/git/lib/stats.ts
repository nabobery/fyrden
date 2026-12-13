/** The `q` quantile of ascending `sorted` values, by nearest rank; 0 for none. */
export function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  return sorted[
    Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))
  ] as number;
}

/** `total` items in `parts` groups, sizes differing by at most one; none empty. */
export function splitEvenly(total: number, parts: number): number[] {
  if (parts > total) throw new Error(`${parts} groups of ${total} items: at most ${total}`);
  return Array.from(
    { length: parts },
    (_, i) => Math.floor(((i + 1) * total) / parts) - Math.floor((i * total) / parts),
  );
}

export interface Summary {
  readonly count: number;
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
}

export function summarize(values: readonly number[]): Summary {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: quantile(sorted, 0.5),
    p95: quantile(sorted, 0.95),
    max: sorted.at(-1) ?? 0,
  };
}

/** Values rounded to two decimals, for printing only: thresholds compare the unrounded ones. */
export function forDisplay(values: Readonly<Record<string, number>>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => [name, Math.round(value * 100) / 100]),
  );
}

/**
 * `<prefix>.p50_ms`, `.p95_ms` and `.max_ms` of `ms`; none without a sample,
 * so a threshold on one fails as unmeasured instead of passing on a 0.
 */
export function percentiles(prefix: string, ms: readonly number[]): Record<string, number> {
  if (ms.length === 0) return {};
  const s = summarize(ms);
  return { [`${prefix}.p50_ms`]: s.p50, [`${prefix}.p95_ms`]: s.p95, [`${prefix}.max_ms`]: s.max };
}
