/*
 * The org export archive, format version 1: its version, its layout and
 * the bounds a reader checks before allocating. A reader refuses a major
 * version other than 1 and a newer minor than it knows (a newer minor may
 * carry data it would drop), and every object refuses unknown fields: an
 * import that loses data silently is not a round trip. The manifest and
 * every JSON Lines line are canonical: exactly `JSON.stringify` of
 * `JSON.parse` of their text. A reader refuses any other text, so a
 * duplicate member, whitespace, an escape or a number spelling that
 * `JSON.stringify` does not write cannot carry data the parsed value drops.
 * Writers emit members in schema order; the check does not require it.
 */

import { isId } from "../ids.js";

export const EXPORT_FORMAT_NAME = "fyrden-export";
export const EXPORT_FORMAT_MAJOR = 1;
/** The newest minor this reader knows; older minors parse (minors only add optional data). */
export const EXPORT_FORMAT_MINOR = 0;

/** `manifest.json` at most: it has a fixed shape, the plans list its largest part. */
export const MAX_MANIFEST_BYTES = 64 * 1024;
/**
 * One JSON Lines line at most, its newline included. The largest entity, a
 * release with every string at its bound and each code unit escaped to six
 * bytes, is about 0.75 MiB.
 */
export const MAX_LINE_BYTES = 1024 * 1024;
export const MAX_ENTITIES_PER_FILE = 10_000_000;
/** Any one file or asset object at most (8 TiB): an allocation ceiling, not a plan limit. */
export const MAX_FILE_BYTES = 2 ** 43;
export const MAX_EXPORT_REPOS = 100_000;
export const MAX_EXPORT_PRINCIPALS = 1_000_000;
/** Plans a manifest records eligibility for at most. */
export const MAX_EXPORT_PLANS = 8;
/** Errors a check reports at most; it stops collecting after these. */
export const MAX_REPORTED_ERRORS = 100;

export type ExportFormatErrorCode =
  | "not_an_export"
  | "unsupported_version"
  | "too_large"
  | "invalid"
  | "inconsistent"
  /** A reference that must resolve and does not. */
  | "dangling";

export interface ExportFormatError {
  readonly code: ExportFormatErrorCode;
  readonly message: string;
  /** Where in the value, for `invalid` and `inconsistent`. */
  readonly path?: readonly (string | number)[];
}

export type ExportParse<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: ExportFormatError };

export const formatError = (
  code: ExportFormatErrorCode,
  message: string,
  path?: readonly (string | number)[],
): { readonly ok: false; readonly error: ExportFormatError } => ({
  ok: false,
  error: path === undefined ? { code, message } : { code, message, path },
});

/** The bytes of `text` as UTF-8, a lone surrogate counted as U+FFFD's three; without encoding it. */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * A key equal for two texts exactly when SQLite's `NOCASE` collation
 * compares them equal: ASCII letters' case ignored, others kept, and
 * nothing after a NUL compared (only the lengths still differ), and a
 * lone surrogate taken as U+FFFD, as Node's SQLite binding stores it (the
 * Workerd binding is unverified). Storage's
 * unique indexes on names use it.
 */
export function sqliteNocaseKey(raw: string): string {
  const text = raw.toWellFormed();
  const nul = text.indexOf("\u0000");
  const compared = (nul < 0 ? text : text.slice(0, nul)).replace(/[A-Z]/g, (c) => c.toLowerCase());
  return nul < 0 ? compared : `${compared}\u0000${utf8Length(text)}`;
}

export interface BoundedJson {
  readonly value: unknown;
  /** The text is exactly `JSON.stringify` of `value`, as every version 1 writer emits it. */
  readonly canonical: boolean;
}

/**
 * `JSON.parse` of text within `maxBytes`, or the refusal: the bound is
 * checked before parsing. Whether the text is canonical is reported, not
 * refused, so a manifest's version can be read first.
 */
export function readBoundedJson(text: string, maxBytes: number): ExportParse<BoundedJson> {
  // A UTF-16 unit is at most three UTF-8 bytes; only text that could be over is measured.
  if (text.length > maxBytes || (text.length * 3 > maxBytes && utf8Length(text) > maxBytes))
    return formatError("too_large", `over ${maxBytes} bytes`);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return formatError("invalid", "not JSON");
  }
  return { ok: true, value: { value, canonical: writesBackAs(value, text) } };
}

function writesBackAs(value: unknown, text: string): boolean {
  try {
    return JSON.stringify(value) === text;
  } catch {
    return false;
  }
}

export const notCanonical = () =>
  formatError(
    "invalid",
    "not canonical JSON: the text must be exactly JSON.stringify of its value",
  );

/** `readBoundedJson`, refusing text that is not canonical. */
export function parseBoundedJson(text: string, maxBytes: number): ExportParse<unknown> {
  const json = readBoundedJson(text, maxBytes);
  if (!json.ok) return json;
  return json.value.canonical ? { ok: true, value: json.value.value } : notCanonical();
}

export interface ExportFormatVersion {
  readonly major: number;
  readonly minor: number;
}

/**
 * The format version of a parsed manifest, read before anything else in
 * it: `not_an_export` without the format's name, `unsupported_version` for
 * another safe-integer major whatever its minor (another major may change
 * the minor), or a newer minor than this reader knows.
 */
export function readFormatVersion(value: unknown): ExportParse<ExportFormatVersion> {
  const format =
    value !== null && typeof value === "object"
      ? (value as { format?: unknown }).format
      : undefined;
  const { name, major, minor } = (format ?? {}) as Record<string, unknown>;
  if (format === null || typeof format !== "object" || name !== EXPORT_FORMAT_NAME)
    return formatError("not_an_export", "no fyrden-export format", ["format"]);
  if (!Number.isSafeInteger(major))
    return formatError("invalid", "format version must be integers", ["format"]);
  if (major !== EXPORT_FORMAT_MAJOR)
    return formatError(
      "unsupported_version",
      `format ${major}; this reader takes ${EXPORT_FORMAT_MAJOR}.0 to ${EXPORT_FORMAT_MAJOR}.${EXPORT_FORMAT_MINOR}`,
      ["format"],
    );
  if (!Number.isSafeInteger(minor) || (minor as number) < 0)
    return formatError("invalid", "format version must be integers", ["format"]);
  if ((minor as number) > EXPORT_FORMAT_MINOR)
    return formatError(
      "unsupported_version",
      `format ${major}.${minor}; this reader takes ${EXPORT_FORMAT_MAJOR}.0 to ${EXPORT_FORMAT_MAJOR}.${EXPORT_FORMAT_MINOR}`,
      ["format"],
    );
  return { ok: true, value: { major: major as number, minor: minor as number } };
}

/** The files of each repository, by the key a repository entry names them under. */
export const ENTITY_FILES = {
  issues: "issues.jsonl",
  issueTombstones: "issue-tombstones.jsonl",
  pulls: "pulls.jsonl",
  pullHeads: "pull-heads.jsonl",
  comments: "comments.jsonl",
  reviews: "reviews.jsonl",
  reviewThreads: "review-threads.jsonl",
  reviewComments: "review-comments.jsonl",
  labels: "labels.jsonl",
  milestones: "milestones.jsonl",
  releases: "releases.jsonl",
} as const;
export type EntityFile = keyof typeof ENTITY_FILES;

function repoDir(repo: string): string {
  if (!isId(repo, "rep")) throw new RangeError("not a repository id");
  return `repos/${repo}`;
}

/** The archive's paths: each derived from a source repository id or an asset id, never a user-chosen name. */
export const exportPaths = {
  manifest: "manifest.json",
  principals: "principals.jsonl",
  repos: "repos.jsonl",
  bundle: (repo: string) => `${repoDir(repo)}/repo.bundle`,
  missingObjects: (repo: string) => `${repoDir(repo)}/missing-objects.jsonl`,
  entities: (repo: string, file: EntityFile) => {
    if (!Object.hasOwn(ENTITY_FILES, file)) throw new RangeError("not an entity file");
    return `${repoDir(repo)}/${ENTITY_FILES[file]}`;
  },
  asset: (repo: string, assetId: number) => {
    if (!Number.isSafeInteger(assetId) || assetId < 1) throw new RangeError("not an asset id");
    return `${repoDir(repo)}/assets/${assetId}`;
  },
} as const;
