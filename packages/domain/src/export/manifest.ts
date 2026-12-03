import { z } from "zod";
import { isId } from "../ids.js";
import {
  type ImportLimits,
  type RecordedPlan,
  type RecordedRepoReason,
  recordRepoReasons,
} from "./eligibility.js";
import {
  EXPORT_FORMAT_MAJOR,
  EXPORT_FORMAT_NAME,
  type ExportFormatError,
  type ExportParse,
  exportPaths,
  MAX_EXPORT_PLANS,
  MAX_EXPORT_PRINCIPALS,
  MAX_EXPORT_REPOS,
  MAX_MANIFEST_BYTES,
  MAX_REPORTED_ERRORS,
  parseBoundedJson,
  readFormatVersion,
  utf8Length,
} from "./format.js";
import {
  EXPORT_BOUNDS,
  type ExportRepoEntry,
  FileDescriptorSchema,
  zodInvalid,
} from "./schema-v1.js";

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
    minor: safe,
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
  /** The exporter's judgement, per plan it knows; an importer judges again with its own limits. */
  eligibility: z
    .array(RecordedPlanSchema)
    .min(1)
    .max(MAX_EXPORT_PLANS)
    .refine(
      (plans) => new Set(plans.map((p) => p.plan)).size === plans.length,
      "a plan appears twice",
    ),
});

export type ExportManifest = z.infer<typeof ExportManifestSchema>;

/**
 * `manifest.json`'s text as a manifest, or why not: its size before
 * parsing, its format version before its shape, unknown fields refused.
 */
export function parseManifest(text: string): ExportParse<ExportManifest> {
  const json = parseBoundedJson(text, MAX_MANIFEST_BYTES);
  if (!json.ok) return json;
  const version = readFormatVersion(json.value);
  if (!version.ok) return version;
  const parsed = ExportManifestSchema.safeParse(json.value);
  return parsed.success ? { ok: true, value: parsed.data } : zodInvalid(parsed.error);
}

/** A manifest as its text; an invalid or oversized one throws, being the exporter's bug. */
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

/** ASCII letters' case ignored, as the directory's `NOCASE` index compares names. */
const foldName = (name: string) => name.replace(/[A-Z]/g, (c) => c.toLowerCase());

/**
 * Whether the repository entries agree with the manifest and with each
 * other, fed one entry at a time: their count, the totals they sum to,
 * every recorded verdict (each plan's record in the manifest and each
 * repository's reasons in its entry, re-judged from the entry's own
 * measures), one entry per repository, and names unique under ASCII case
 * folding. Checks the archive against itself; whether an importer takes
 * it is the importer's own judgement. Holds two keys per repository.
 */
export class ArchiveEntriesCheck {
  readonly #manifest: ExportManifest;
  readonly #limits: ImportLimits[];
  readonly #ids = new Set<string>();
  readonly #names = new Set<string>();
  readonly #sums = new Map<(typeof TOTALS)[number], bigint>(TOTALS.map((k) => [k, 0n]));
  readonly #reposWithReasons: number[];
  readonly #errors: ExportFormatError[] = [];
  #count = 0;

  constructor(manifest: ExportManifest) {
    this.#manifest = manifest;
    this.#limits = manifest.eligibility.map((p) => ({ plan: p.plan, ...p.limits }));
    this.#reposWithReasons = manifest.eligibility.map(() => 0);
  }

  #report(error: ExportFormatError): void {
    if (this.#errors.length < MAX_REPORTED_ERRORS) this.#errors.push(error);
  }

  add(entry: ExportRepoEntry): void {
    this.#count++;
    const id = entry.sourceRepoId;
    if (this.#ids.has(id))
      this.#report(inconsistent("a second entry for this repository", ["repos", id]));
    this.#ids.add(id);
    const name = foldName(entry.repo.name);
    if (this.#names.has(name))
      this.#report(inconsistent("another repository has this name", ["repos", id, "repo", "name"]));
    this.#names.add(name);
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
