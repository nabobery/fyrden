export type BundleErrorCode =
  /** Not "# v2 git bundle" or "# v3 git bundle", or a version the writer does not know. */
  | "bad-signature"
  /** A v3 capability other than `@object-format=sha1`. */
  | "unsupported-capability"
  /** A v3 capability after an object id line, or a prerequisite after a reference. */
  | "bad-line-order"
  /** A prerequisite whose object id is malformed or zero, or whose comment holds a newline. */
  | "bad-prerequisite"
  /** A reference line that is not `<oid> SP <refname>`, or a zero object id. */
  | "bad-reference"
  /** A ref name that is not UTF-8, not valid, or neither under `refs/` nor "HEAD". */
  | "bad-refname"
  | "duplicate-reference"
  /** No reference lines: git refuses to create such a bundle. */
  | "no-references"
  /** The input ends before the blank line that closes the header. */
  | "truncated-header"
  /** The bytes after the header do not start with "PACK". */
  | "bad-pack";

export class BundleError extends Error {
  readonly code: BundleErrorCode;
  /** The header line (1-based) at fault, when there is one. */
  readonly line: number | undefined;
  constructor(code: BundleErrorCode, detail: string, line?: number) {
    super(line === undefined ? `${code}: ${detail}` : `${code} on line ${line}: ${detail}`);
    this.name = "BundleError";
    this.code = code;
    this.line = line;
  }
}
