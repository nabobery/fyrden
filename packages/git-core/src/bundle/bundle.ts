import { concatBytes, copyBytes, latin1, latin1Bytes, startsWithAscii } from "../object/bytes.js";
import {
  isZeroOid,
  OID_BYTES,
  OID_HEX_LENGTH,
  type Oid,
  oidToHex,
  parseOidHex,
} from "../object/oid.js";
import { isValidRefname } from "../refs/refname.js";
import { BundleError } from "./errors.js";

export { BundleError, type BundleErrorCode } from "./errors.js";

/*
 * git bundle files, formats v2 and v3 (gitformat-bundle(5),
 * https://git-scm.com/docs/gitformat-bundle; checked against the git CLI by
 * test/bundle/bundle.git-oracle.test.ts):
 *
 *   "# v2 git bundle" LF | "# v3 git bundle" LF
 *   *("@" key ["=" value] LF)        v3 only
 *   *("-" oid [SP comment] LF)       prerequisites
 *   *(oid SP refname LF)             references
 *   LF
 *   pack
 *
 * SHA-1 only: a v3 bundle may name `@object-format=sha1`; any other
 * capability (sha256, `@filter`, anything unknown) is refused, as git
 * refuses capabilities it does not know.
 *
 * The reader is stricter than git's own (measured with `git bundle
 * list-heads`, git 2.50.1), which also takes a tab after the id, trailing
 * whitespace, a capability after an id line, and ref names that are invalid,
 * duplicated or outside `refs/`. Ref names must be UTF-8 and either `HEAD` or
 * under `refs/`, so some bundles git writes are refused (`bad-refname`): one
 * naming `ORIG_HEAD`, or a branch whose name is not UTF-8.
 */

export type BundleVersion = 2 | 3;

export interface BundlePrerequisite {
  /** An object the receiving repository must already have; the pack may delta against it. */
  readonly oid: Oid;
  /** The text after the id (git writes the commit's subject); absent when the line has none. */
  readonly comment?: Uint8Array;
}

export interface BundleReference {
  readonly oid: Oid;
  /** A ref name under `refs/` (`refs/heads/main`), or `HEAD`. */
  readonly name: string;
}

export interface BundleHeader {
  readonly version: BundleVersion;
  readonly prerequisites: readonly BundlePrerequisite[];
  /** In file order; at least one, names unique. */
  readonly references: readonly BundleReference[];
}

export interface Bundle extends BundleHeader {
  /** Where the pack starts in the input. */
  readonly packOffset: number;
  /** The pack: a view of the input from `packOffset` to its end, not a copy. */
  readonly pack: Uint8Array;
}

const LF = 0x0a;
const SP = 0x20;
const AT = 0x40;
const DASH = 0x2d;
const SIGNATURE_V2 = "# v2 git bundle";
const SIGNATURE_V3 = "# v3 git bundle";
const OBJECT_FORMAT_SHA1 = "@object-format=sha1";
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Parses a whole bundle held in memory. Every header line is checked before
 * it returns, so a caller that writes nothing until this succeeds never
 * acts on a bad header. The pack is only checked for its "PACK" signature;
 * parsing it, and checking the prerequisites exist, are the caller's.
 */
export function readBundle(input: Uint8Array): Bundle {
  let at = 0;
  let lineNumber = 0;
  const nextLine = (): Uint8Array => {
    const eol = input.indexOf(LF, at);
    if (eol < 0) throw new BundleError("truncated-header", "no blank line ends the header");
    const line = input.subarray(at, eol);
    at = eol + 1;
    lineNumber++;
    return line;
  };

  const signature = nextLine();
  const version = isLine(signature, SIGNATURE_V2)
    ? 2
    : isLine(signature, SIGNATURE_V3)
      ? 3
      : undefined;
  if (version === undefined) throw new BundleError("bad-signature", "not a v2 or v3 git bundle", 1);

  const prerequisites: BundlePrerequisite[] = [];
  const references: BundleReference[] = [];
  const names = new Set<string>();
  for (let line = nextLine(); line.length > 0; line = nextLine()) {
    if (version === 3 && line[0] === AT) {
      if (prerequisites.length > 0 || references.length > 0) {
        throw new BundleError("bad-line-order", "capability after the first object id", lineNumber);
      }
      if (!isLine(line, OBJECT_FORMAT_SHA1)) {
        throw new BundleError("unsupported-capability", preview(line), lineNumber);
      }
    } else if (line[0] === DASH) {
      if (references.length > 0) {
        throw new BundleError("bad-line-order", "prerequisite after a reference", lineNumber);
      }
      prerequisites.push(parsePrerequisite(line, lineNumber));
    } else {
      const reference = parseReference(line, lineNumber);
      if (names.has(reference.name)) {
        throw new BundleError("duplicate-reference", reference.name, lineNumber);
      }
      names.add(reference.name);
      references.push(reference);
    }
  }
  if (references.length === 0) throw new BundleError("no-references", "the bundle names no refs");
  const pack = input.subarray(at);
  if (!startsWithAscii(pack, 0, "PACK")) {
    throw new BundleError("bad-pack", "the data after the header is not a pack");
  }
  return { version, prerequisites, references, packOffset: at, pack };
}

function parsePrerequisite(line: Uint8Array, lineNumber: number): BundlePrerequisite {
  const oid = parseOidHex(line, 1);
  const rest = line.subarray(1 + OID_HEX_LENGTH);
  if (oid === undefined || isZeroOid(oid) || (rest.length > 0 && rest[0] !== SP)) {
    throw new BundleError("bad-prerequisite", "expected '-' <oid> [SP comment]", lineNumber);
  }
  return rest.length === 0 ? { oid } : { oid, comment: copyBytes(rest, 1) };
}

function parseReference(line: Uint8Array, lineNumber: number): BundleReference {
  const oid = parseOidHex(line, 0);
  if (
    oid === undefined ||
    isZeroOid(oid) ||
    line.length <= OID_HEX_LENGTH + 1 ||
    line[OID_HEX_LENGTH] !== SP
  ) {
    throw new BundleError("bad-reference", "expected <oid> SP <refname>", lineNumber);
  }
  const nameBytes = line.subarray(OID_HEX_LENGTH + 1);
  const name = refnameOf(nameBytes);
  if (typeof name !== "string") throw new BundleError("bad-refname", name.problem, lineNumber);
  return { oid, name };
}

function refnameOf(nameBytes: Uint8Array): string | { problem: string } {
  if (!isValidRefname(nameBytes, { allowOneLevel: true })) return { problem: "invalid ref name" };
  let name: string;
  try {
    name = utf8.decode(nameBytes);
  } catch {
    return { problem: "ref name is not UTF-8" };
  }
  return name === "HEAD" || name.startsWith("refs/")
    ? name
    : { problem: "ref name is neither HEAD nor under refs/" };
}

/**
 * The header bytes of a bundle, through the blank line before the pack.
 * Deterministic: lines appear in the order given, v3 always with
 * `@object-format=sha1`. Refuses what `readBundle` would refuse.
 */
export function encodeBundleHeader(header: BundleHeader): Uint8Array {
  const signature =
    header.version === 2 ? SIGNATURE_V2 : header.version === 3 ? SIGNATURE_V3 : undefined;
  if (signature === undefined) {
    throw new BundleError("bad-signature", `unknown bundle version ${String(header.version)}`);
  }
  const parts: Uint8Array[] = [latin1Bytes(`${signature}\n`)];
  if (header.version === 3) parts.push(latin1Bytes(`${OBJECT_FORMAT_SHA1}\n`));
  for (const { oid, comment } of header.prerequisites) {
    if (!isObjectId(oid) || comment?.includes(LF)) {
      throw new BundleError("bad-prerequisite", "a non-zero oid and a comment without a newline");
    }
    parts.push(latin1Bytes(`-${oidToHex(oid)}`));
    if (comment !== undefined) parts.push(Uint8Array.of(SP), comment);
    parts.push(Uint8Array.of(LF));
  }
  if (header.references.length === 0) {
    throw new BundleError("no-references", "a bundle names at least one ref");
  }
  const names = new Set<string>();
  for (const { oid, name } of header.references) {
    if (!isObjectId(oid)) throw new BundleError("bad-reference", `bad object id for ${name}`);
    const nameBytes = new TextEncoder().encode(name);
    const checked = refnameOf(nameBytes);
    if (checked !== name) {
      throw new BundleError(
        "bad-refname",
        typeof checked === "string" ? "invalid ref name" : checked.problem,
      );
    }
    if (names.has(name)) throw new BundleError("duplicate-reference", name);
    names.add(name);
    parts.push(latin1Bytes(`${oidToHex(oid)} `), nameBytes, Uint8Array.of(LF));
  }
  parts.push(Uint8Array.of(LF));
  return concatBytes(parts);
}

/** A bundle: the header, then the pack (as written by `PackBuilder`, for example). */
export function writeBundle(header: BundleHeader, pack: Uint8Array): Uint8Array {
  if (!startsWithAscii(pack, 0, "PACK")) throw new BundleError("bad-pack", "not a pack");
  return concatBytes([encodeBundleHeader(header), pack]);
}

/**
 * The prerequisites `has` does not find, in bundle order. The store owns
 * that answer; a bundle whose prerequisites are not all present cannot be
 * unpacked.
 */
export async function missingPrerequisites(
  prerequisites: readonly BundlePrerequisite[],
  has: (oid: Oid) => boolean | Promise<boolean>,
): Promise<Oid[]> {
  const missing: Oid[] = [];
  for (const { oid } of prerequisites) {
    if (!(await has(oid))) missing.push(oid);
  }
  return missing;
}

function isLine(line: Uint8Array, expected: string): boolean {
  return line.length === expected.length && startsWithAscii(line, 0, expected);
}

function preview(line: Uint8Array): string {
  return line.length > 64 ? `${latin1(line.subarray(0, 64))}...` : latin1(line);
}

function isObjectId(oid: Uint8Array): oid is Oid {
  return oid.length === OID_BYTES && !isZeroOid(oid as Oid);
}
