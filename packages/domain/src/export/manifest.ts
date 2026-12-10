import { z } from "zod";
import { isId } from "../ids.js";
import {
  EXPORT_PLANS,
  type ImportLimits,
  type RecordedPlan,
  type RecordedRepoReason,
  recordRepoReasons,
} from "./eligibility.js";
import {
  EXPORT_FORMAT_MAJOR,
  EXPORT_FORMAT_MINOR,
  EXPORT_FORMAT_NAME,
  type ExportFormatError,
  type ExportParse,
  exportPaths,
  MAX_EXPORT_PLANS,
  MAX_EXPORT_PRINCIPALS,
  MAX_EXPORT_REPOS,
  MAX_MANIFEST_BYTES,
  MAX_REPORTED_ERRORS,
  notCanonical,
  readBoundedJson,
  readFormatVersion,
  sqliteNocaseKey,
  utf8Length,
} from "./format.js";
import {
  EXPORT_BOUNDS,
  type ExportRepoEntry,
  FileDescriptorSchema,
  zodInvalid,
} from "./schema-v1.js";
import { validationKeysOf } from "./validate.js";

const safe = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

const descriptor = (path: string, maxCount: number) =>
  FileDescriptorSchema.extend({ path: z.literal(path), count: safe.max(maxCount) });

const RecordedPlanSchema = z
  .strictObject({
    plan: z.string().min(1).max(EXPORT_BOUNDS.plan),
    limits: z.strictObject({
      maxPackBytesPerRepo: safe,
      maxDeclaredObjectsPerRepo: safe,
      maxHeaderEntriesPerRepo: safe,
      maxHeaderBytesPerRepo: safe,
      maxValidationKeysPerRepo: safe,
      maxRowsWritten: safe,
    }),
    eligible: z.boolean(),
    reposWithReasons: safe.max(MAX_EXPORT_REPOS),
    rowsWritten: z.strictObject({ measured: safe, limit: safe, over: z.boolean() }),
  })
  .superRefine((plan, ctx) => {
    const { rowsWritten: rows } = plan;
    if (rows.limit !== plan.limits.maxRowsWritten)
      ctx.addIssue({
        code: "custom",
        path: ["rowsWritten", "limit"],
        message: "must be the plan's row limit",
      });
    if (rows.over !== rows.measured > rows.limit)
      ctx.addIssue({
        code: "custom",
        path: ["rowsWritten", "over"],
        message: "must say whether measured is over limit",
      });
    if (plan.eligible !== (plan.reposWithReasons === 0 && !rows.over))
      ctx.addIssue({
        code: "custom",
        path: ["eligible"],
        message: "eligible exactly without a reason",
      });
  });

/** `manifest.json`: what the archive is, where it came from, what it holds and what importing it takes. */
export const ExportManifestSchema = z.strictObject({
  format: z.strictObject({
    name: z.literal(EXPORT_FORMAT_NAME),
    major: z.literal(EXPORT_FORMAT_MAJOR),
    minor: safe.max(EXPORT_FORMAT_MINOR),
  }),
  producer: z.strictObject({ release: z.string().max(EXPORT_BOUNDS.release) }),
  source: z.strictObject({
    deploymentId: z.string().max(EXPORT_BOUNDS.deploymentId),
    orgId: z
      .string()
      .length(30)
      .refine((s) => isId(s, "org"), "not an organisation id"),
    orgHandle: z.string().max(EXPORT_BOUNDS.handle),
  }),
  createdAt: safe,
  principals: descriptor(exportPaths.principals, MAX_EXPORT_PRINCIPALS),
  repos: descriptor(exportPaths.repos, MAX_EXPORT_REPOS),
  /** Sums over the repository entries. */
  totals: z.strictObject({
    packBytes: safe,
    declaredObjects: safe,
    estimatedRowsWritten: safe,
    assets: safe,
    assetBytes: safe,
  }),
  /**
   * The exporter's judgement for each plan it knows, `EXPORT_PLANS` always
   * among them, in the order it recorded them: each repository entry's
   * `eligibility` follows that order. An importer judges again with its
   * own limits.
   */
  eligibility: z
    .array(RecordedPlanSchema)
    .max(MAX_EXPORT_PLANS)
    .refine(
      (plans) => new Set(plans.map((p) => p.plan)).size === plans.length,
      "a plan appears twice",
    )
    .refine(
      (plans) => EXPORT_PLANS.every((plan) => plans.some((p) => p.plan === plan)),
      `must record every plan of ${EXPORT_PLANS.join(", ")}`,
    ),
});

export type ExportManifest = z.infer<typeof ExportManifestSchema>;

/**
 * `manifest.json`'s text as a manifest, or why not: its size before
 * parsing, its format version before its shape or whether its text is
 * canonical, unknown fields refused.
 */
export function parseManifest(text: string): ExportParse<ExportManifest> {
  const json = readBoundedJson(text, MAX_MANIFEST_BYTES);
  if (!json.ok) return json;
  const { value, canonical } = json.value;
  const version = readFormatVersion(value);
  if (!version.ok) return version;
  if (!canonical) return notCanonical();
  const parsed = ExportManifestSchema.safeParse(value);
  return parsed.success ? { ok: true, value: parsed.data } : zodInvalid(parsed.error);
}

/**
 * A manifest as its canonical text, `JSON.stringify` of the schema-checked
 * value; an invalid or oversized one throws, being the exporter's bug.
 */
export function encodeManifest(manifest: ExportManifest): string {
  const parsed = ExportManifestSchema.safeParse(manifest);
  if (!parsed.success) throw new RangeError(`invalid manifest: ${parsed.error.issues[0]?.message}`);
  const text = JSON.stringify(parsed.data);
  if (utf8Length(text) > MAX_MANIFEST_BYTES)
    throw new RangeError(`manifest over ${MAX_MANIFEST_BYTES} bytes`);
  return text;
}

const inconsistent = (message: string, path: (string | number)[]): ExportFormatError => ({
  code: "inconsistent",
  message,
  path,
});

const TOTALS = [
  "packBytes",
  "declaredObjects",
  "estimatedRowsWritten",
  "assets",
  "assetBytes",
] as const;

const totalOf = (entry: ExportRepoEntry, key: (typeof TOTALS)[number]): number =>
  key === "assets"
    ? entry.assets.count
    : key === "assetBytes"
      ? entry.assets.bytes
      : entry.measures[key];

const sameReasons = (a: readonly RecordedRepoReason[], b: readonly RecordedRepoReason[]) =>
  a.length === b.length &&
  a.every(
    (r, i) => r.code === b[i]?.code && r.measured === b[i]?.measured && r.limit === b[i]?.limit,
  );

function derivedMeasures(entry: ExportRepoEntry): [keyof ExportRepoEntry["measures"], bigint][] {
  const { git, measures } = entry;
  const keys: [keyof ExportRepoEntry["measures"], bigint][] = [
    ["validationKeys", BigInt(validationKeysOf(entry))],
  ];
  if (git.bundle === null)
    return [
      ...keys,
      ["packBytes", 0n],
      ["declaredObjects", 0n],
      ["headerEntries", 0n],
      ["headerBytes", 0n],
    ];
  return [
    ...keys,
    [
      "headerEntries",
      BigInt(git.refs) + BigInt(git.syntheticRefs) + (git.head === "branch" ? 1n : 0n),
    ],
    ["headerBytes", BigInt(git.bundle.bytes) - BigInt(measures.packBytes)],
  ];
}

/**
 * Whether the repository entries agree with the manifest and with each
 * other, fed one entry at a time in increasing repository id order: their
 * count, the totals they sum to, the measures each entry's git state
 * fixes, every recorded verdict (each plan's record in the manifest and
 * each repository's reasons in its entry, re-judged from the entry's own
 * measures), and names unique as the directory's `NOCASE` index compares
 * them. Checks the archive against itself; whether an importer takes it
 * is the importer's own judgement. Holds one name key per repository
 * and the last id.
 */
export class ArchiveEntriesCheck {
  readonly #manifest: ExportManifest;
  readonly #limits: ImportLimits[];
  readonly #names = new Set<string>();
  readonly #sums = new Map<(typeof TOTALS)[number], bigint>(TOTALS.map((k) => [k, 0n]));
  readonly #reposWithReasons: number[];
  readonly #errors: ExportFormatError[] = [];
  #first: ExportFormatError | undefined;
  #lastId: string | undefined;
  #count = 0;

  constructor(manifest: ExportManifest) {
    this.#manifest = manifest;
    this.#limits = manifest.eligibility.map((p) => ({ plan: p.plan, ...p.limits }));
    this.#reposWithReasons = manifest.eligibility.map(() => 0);
  }

  #report(error: ExportFormatError): void {
    this.#first ??= error;
    if (this.#errors.length < MAX_REPORTED_ERRORS) this.#errors.push(error);
  }

  /**
   * Feeds the next entry; returns the first error it raised, if any. An
   * entry past the manifest's count is not read at all.
   */
  add(entry: ExportRepoEntry): ExportFormatError | undefined {
    this.#first = undefined;
    const at = this.#count++;
    if (at >= this.#manifest.repos.count) {
      this.#report(
        inconsistent(`past the declared ${this.#manifest.repos.count} entries`, ["repos", at]),
      );
      return this.#first;
    }
    const id = entry.sourceRepoId;
    if (this.#lastId !== undefined && id <= this.#lastId)
      this.#report(
        inconsistent("entries must be in increasing id order", ["repos", id, "sourceRepoId"]),
      );
    this.#lastId = id;
    const name = sqliteNocaseKey(entry.repo.name);
    if (this.#names.has(name))
      this.#report(inconsistent("another repository has this name", ["repos", id, "repo", "name"]));
    this.#names.add(name);
    for (const [field, wanted] of derivedMeasures(entry))
      if (BigInt(entry.measures[field]) !== wanted)
        this.#report(inconsistent(`must be ${wanted}`, ["repos", id, "measures", field]));
    for (const key of TOTALS)
      this.#sums.set(key, (this.#sums.get(key) ?? 0n) + BigInt(totalOf(entry, key)));

    const recorded = entry.eligibility;
    let agrees = recorded.length === this.#limits.length;
    this.#limits.forEach((limits, i) => {
      const reasons = recordRepoReasons({ repo: id, ...entry.measures }, limits);
      if (reasons.length > 0) this.#reposWithReasons[i] = (this.#reposWithReasons[i] ?? 0) + 1;
      const r = recorded[i];
      if (r === undefined || r.plan !== limits.plan || !sameReasons(r.reasons, reasons))
        agrees = false;
    });
    if (!agrees)
      this.#report(
        inconsistent("must give this repository's reasons for each plan, in the manifest's order", [
          "repos",
          id,
          "eligibility",
        ]),
      );
    return this.#first;
  }

  /** Every disagreement found, at most `MAX_REPORTED_ERRORS`; empty when the entries agree. */
  finish(): ExportFormatError[] {
    const manifest = this.#manifest;
    if (manifest.repos.count !== this.#count)
      this.#report(inconsistent(`${this.#count} repository entries`, ["repos", "count"]));
    for (const key of TOTALS) {
      const sum = this.#sums.get(key) ?? 0n;
      if (sum !== BigInt(manifest.totals[key]))
        this.#report(inconsistent(`entries sum to ${sum}`, ["totals", key]));
    }
    const rows = this.#sums.get("estimatedRowsWritten") ?? 0n;
    manifest.eligibility.forEach((recorded: RecordedPlan, i) => {
      const over = rows > BigInt(recorded.limits.maxRowsWritten);
      const reposWithReasons = this.#reposWithReasons[i] ?? 0;
      if (
        recorded.reposWithReasons !== reposWithReasons ||
        BigInt(recorded.rowsWritten.measured) !== rows ||
        recorded.rowsWritten.over !== over ||
        recorded.eligible !== (reposWithReasons === 0 && !over)
      )
        this.#report(inconsistent("the entries judge otherwise", ["eligibility", i]));
    });
    return [...this.#errors];
  }
}
