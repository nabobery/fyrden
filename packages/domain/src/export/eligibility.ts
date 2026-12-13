/**
 * Whether an archive can be imported within a plan's limits, judged from
 * measured quantities. The limits are data: their values are the caller's,
 * not this module's. An archive records the exporter's judgement for the
 * plans it knows; an importer judges again with its own limits and
 * measures it derived itself.
 */

import { MAX_EXPORT_PLANS } from "./format.js";

/** A plan's name at most, in UTF-16 code units, as the manifest records it. */
export const MAX_PLAN_NAME_LENGTH = 32;

export interface ImportLimits {
  readonly plan: string;
  readonly maxPackBytesPerRepo: number;
  readonly maxDeclaredObjectsPerRepo: number;
  /** Ref records in a bundle header, `HEAD` and synthetic refs included. */
  readonly maxHeaderEntriesPerRepo: number;
  readonly maxHeaderBytesPerRepo: number;
  /** Keys and relations validating one repository holds at once. */
  readonly maxValidationKeysPerRepo: number;
  /** Rows the whole import may write: the plan's row budget is shared. */
  readonly maxRowsWritten: number;
}

export interface RepoImportMeasures {
  readonly repo: string;
  readonly packBytes: number;
  readonly declaredObjects: number;
  readonly headerEntries: number;
  readonly headerBytes: number;
  readonly validationKeys: number;
  readonly estimatedRowsWritten: number;
}

const PER_REPO = [
  { code: "pack_bytes", measure: "packBytes", limit: "maxPackBytesPerRepo" },
  { code: "header_bytes", measure: "headerBytes", limit: "maxHeaderBytesPerRepo" },
  { code: "declared_objects", measure: "declaredObjects", limit: "maxDeclaredObjectsPerRepo" },
  { code: "header_entries", measure: "headerEntries", limit: "maxHeaderEntriesPerRepo" },
  { code: "validation_keys", measure: "validationKeys", limit: "maxValidationKeysPerRepo" },
] as const satisfies readonly {
  readonly code: RepoReasonCode;
  readonly measure: keyof RepoImportMeasures;
  readonly limit: keyof ImportLimits;
}[];

export const REPO_REASON_CODES = [
  "pack_bytes",
  "header_bytes",
  "declared_objects",
  "header_entries",
  "validation_keys",
] as const;
export type RepoReasonCode = (typeof REPO_REASON_CODES)[number];
export type MeasuredReasonCode = RepoReasonCode | "rows_written";

export interface MeasuredReason {
  readonly code: MeasuredReasonCode;
  /** The repository over its limit; null for the archive as a whole. */
  readonly repo: string | null;
  readonly measured: number;
  readonly limit: number;
}

/**
 * The archive's rows written sum past `Number.MAX_SAFE_INTEGER`: over any
 * limit, and outside the range where a number is exact, so no measure is
 * given.
 */
export interface ImportSumRefusal {
  readonly code: "sum_unrepresentable";
  readonly repo: null;
  readonly quantity: "estimatedRowsWritten";
  readonly limit: number;
}

export type ImportReason = MeasuredReason | ImportSumRefusal;
export type ImportReasonCode = ImportReason["code"];

export type ImportVerdict =
  | { readonly eligible: true }
  | { readonly eligible: false; readonly reasons: readonly ImportReason[] };

function quantity(value: number, what: string): number {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError(`${what} must be a non-negative safe integer`);
  return value;
}

function checkLimits(limits: ImportLimits): void {
  const { plan } = limits;
  if (typeof plan !== "string" || plan.length < 1 || plan.length > MAX_PLAN_NAME_LENGTH)
    throw new RangeError(`plan must be 1 to ${MAX_PLAN_NAME_LENGTH} code units`);
  for (const { limit } of PER_REPO) quantity(limits[limit], limit);
  quantity(limits.maxRowsWritten, "maxRowsWritten");
}

function repoReasons(repo: RepoImportMeasures, limits: ImportLimits): MeasuredReason[] {
  const reasons: MeasuredReason[] = [];
  for (const { code, measure, limit } of PER_REPO) {
    const measured = quantity(repo[measure], measure);
    if (measured > limits[limit])
      reasons.push({ code, repo: repo.repo, measured, limit: limits[limit] });
  }
  return reasons;
}

function rowsWritten(repos: readonly RepoImportMeasures[]): number | undefined {
  let rows = 0;
  for (const repo of repos) rows += quantity(repo.estimatedRowsWritten, "estimatedRowsWritten");
  return Number.isSafeInteger(rows) ? rows : undefined;
}

function sumRefusal(limits: ImportLimits): ImportSumRefusal {
  return {
    code: "sum_unrepresentable",
    repo: null,
    quantity: "estimatedRowsWritten",
    limit: limits.maxRowsWritten,
  };
}

/**
 * Eligible, or every breached limit: each repository's in archive order
 * (pack bytes, header bytes, declared objects, header entries, validation
 * keys), then the archive's rows written, or `sum_unrepresentable` when
 * they sum past the safe-integer range. A measure equal to its limit is
 * within it.
 */
export function judgeImportEligibility(
  repos: readonly RepoImportMeasures[],
  limits: ImportLimits,
): ImportVerdict {
  checkLimits(limits);
  const reasons: ImportReason[] = repos.flatMap((repo) => repoReasons(repo, limits));
  const rows = rowsWritten(repos);
  if (rows === undefined) reasons.push(sumRefusal(limits));
  else if (rows > limits.maxRowsWritten)
    reasons.push({
      code: "rows_written",
      repo: null,
      measured: rows,
      limit: limits.maxRowsWritten,
    });
  return reasons.length === 0 ? { eligible: true } : { eligible: false, reasons };
}

/** What a manifest records of one plan: its limits and a verdict of a fixed size. */
export interface RecordedPlan {
  readonly plan: string;
  readonly limits: Omit<ImportLimits, "plan">;
  readonly eligible: boolean;
  /** Repositories with a reason of their own (each listed in its repository entry). */
  readonly reposWithReasons: number;
  readonly rowsWritten: {
    readonly measured: number;
    readonly limit: number;
    readonly over: boolean;
  };
}

export interface RecordedRepoReason {
  readonly code: RepoReasonCode;
  readonly measured: number;
  readonly limit: number;
}

/** One repository's breached limits as its entry records them, in code order. */
export function recordRepoReasons(
  repo: RepoImportMeasures,
  limits: ImportLimits,
): RecordedRepoReason[] {
  checkLimits(limits);
  return recordedReasons(repo, limits);
}

function recordedReasons(repo: RepoImportMeasures, limits: ImportLimits): RecordedRepoReason[] {
  return repoReasons(repo, limits).map(({ code, measured, limit }) => ({
    code: code as RepoReasonCode,
    measured,
    limit,
  }));
}

function recordedLimits(limits: ImportLimits): RecordedPlan["limits"] {
  return {
    maxPackBytesPerRepo: limits.maxPackBytesPerRepo,
    maxDeclaredObjectsPerRepo: limits.maxDeclaredObjectsPerRepo,
    maxHeaderEntriesPerRepo: limits.maxHeaderEntriesPerRepo,
    maxHeaderBytesPerRepo: limits.maxHeaderBytesPerRepo,
    maxValidationKeysPerRepo: limits.maxValidationKeysPerRepo,
    maxRowsWritten: limits.maxRowsWritten,
  };
}

export type RecordedEligibility =
  | {
      readonly ok: true;
      readonly plan: RecordedPlan;
      readonly repoReasons: ReadonlyMap<string, readonly RecordedRepoReason[]>;
    }
  | { readonly ok: false; readonly refusal: ImportSumRefusal };

/**
 * The judgement as an archive records it: the plan's fixed-size record for
 * the manifest, and each repository's own reasons for its entry, so the
 * manifest does not grow with the number of repositories. Refused when the
 * rows written sum past the safe-integer range, which no manifest can record.
 */
export function recordEligibility(
  repos: readonly RepoImportMeasures[],
  limits: ImportLimits,
): RecordedEligibility {
  checkLimits(limits);
  const byRepo = new Map<string, readonly RecordedRepoReason[]>();
  let reposWithReasons = 0;
  for (const repo of repos) {
    const reasons = recordedReasons(repo, limits);
    if (reasons.length > 0) reposWithReasons++;
    byRepo.set(repo.repo, reasons);
  }
  const measured = rowsWritten(repos);
  if (measured === undefined) return { ok: false, refusal: sumRefusal(limits) };
  const over = measured > limits.maxRowsWritten;
  return {
    ok: true,
    plan: {
      plan: limits.plan,
      limits: recordedLimits(limits),
      eligible: reposWithReasons === 0 && !over,
      reposWithReasons,
      rowsWritten: { measured, limit: limits.maxRowsWritten, over },
    },
    repoReasons: byRepo,
  };
}

/** The plans every export records eligibility for, whatever others it adds. */
export const EXPORT_PLANS = ["free", "paid"] as const;

export interface RecordedRepoEligibility {
  readonly plan: string;
  readonly reasons: RecordedRepoReason[];
}

export type RecordedExportEligibility =
  | { readonly ok: true; readonly eligibility: RecordedPlan[] }
  /** One refusal per plan, in the order the limits were given. */
  | { readonly ok: false; readonly refusals: readonly ImportSumRefusal[] };

/**
 * What an `ExportEligibility` counted so far, as JSON can hold it: the
 * repositories with reasons per plan, in the order its limits were given,
 * and the rows written summed (a decimal string, as it may pass the
 * safe-integer range).
 */
export interface ExportEligibilityTally {
  readonly limits: readonly ImportLimits[];
  readonly reposWithReasons: readonly number[];
  readonly rowsWritten: string;
}

/**
 * The exporter's judgement, recorded one repository at a time: `entry`
 * gives a repository's own reasons per plan before its entry is encoded,
 * and `finish` the manifest's plan records, in the order the limits were
 * given, or a refusal when the rows written sum past the safe-integer
 * range. Holds one count per plan and the rows sum; `tally` gives them, so
 * a judgement spread over several steps resumes from where it was.
 */
export class ExportEligibility {
  readonly #limits: readonly ImportLimits[];
  #reposWithReasons: number[];
  #rows = 0n;

  /**
   * Throws `RangeError` unless `limits` holds each of `EXPORT_PLANS`, no plan twice, and fits a
   * manifest, and unless `from`, when given, holds counts for the same ordered limits and a rows sum.
   */
  constructor(limits: readonly ImportLimits[], from?: ExportEligibilityTally) {
    if (limits.length > MAX_EXPORT_PLANS) throw new RangeError(`at most ${MAX_EXPORT_PLANS} plans`);
    for (const l of limits) checkLimits(l);
    const plans = new Set(limits.map((l) => l.plan));
    if (plans.size !== limits.length) throw new RangeError("a plan appears twice");
    for (const plan of EXPORT_PLANS)
      if (!plans.has(plan)) throw new RangeError(`no limits for the ${plan} plan`);
    this.#limits = limits.map((l) => ({ plan: l.plan, ...recordedLimits(l) }));
    this.#reposWithReasons = limits.map(() => 0);
    if (from === undefined) return;
    if (
      from.limits?.length !== limits.length ||
      !this.#limits.every((limit, i) => {
        const saved = from.limits[i];
        return (
          saved &&
          (Object.keys(limit) as (keyof ImportLimits)[]).every((key) => saved[key] === limit[key])
        );
      }) ||
      from.reposWithReasons.length !== limits.length ||
      !from.reposWithReasons.every((n) => Number.isSafeInteger(n) && n >= 0) ||
      !/^(0|[1-9][0-9]*)$/.test(from.rowsWritten)
    )
      throw new RangeError("not a tally of these plans");
    this.#reposWithReasons = [...from.reposWithReasons];
    this.#rows = BigInt(from.rowsWritten);
  }

  tally(): ExportEligibilityTally {
    return {
      limits: this.#limits.map((limit) => ({ ...limit })),
      reposWithReasons: [...this.#reposWithReasons],
      rowsWritten: this.#rows.toString(),
    };
  }

  /** Throws `RangeError`, counting nothing, for a measure that is not a non-negative safe integer. */
  entry(repo: RepoImportMeasures): RecordedRepoEligibility[] {
    const rows = quantity(repo.estimatedRowsWritten, "estimatedRowsWritten");
    const recorded = this.#limits.map((limits) => ({
      plan: limits.plan,
      reasons: recordedReasons(repo, limits),
    }));
    recorded.forEach(({ reasons }, i) => {
      if (reasons.length > 0) this.#reposWithReasons[i] = (this.#reposWithReasons[i] ?? 0) + 1;
    });
    this.#rows += BigInt(rows);
    return recorded;
  }

  finish(): RecordedExportEligibility {
    if (this.#rows > BigInt(Number.MAX_SAFE_INTEGER))
      return { ok: false, refusals: this.#limits.map((l) => sumRefusal(l)) };
    const measured = Number(this.#rows);
    return {
      ok: true,
      eligibility: this.#limits.map((limits, i) => {
        const reposWithReasons = this.#reposWithReasons[i] ?? 0;
        const over = measured > limits.maxRowsWritten;
        return {
          plan: limits.plan,
          limits: recordedLimits(limits),
          eligible: reposWithReasons === 0 && !over,
          reposWithReasons,
          rowsWritten: { measured, limit: limits.maxRowsWritten, over },
        };
      }),
    };
  }
}
