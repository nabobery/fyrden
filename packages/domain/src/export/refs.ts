/*
 * Which refs an exported repository's bundle names. Every ref the
 * repository stores goes as it is, except `refs/pull/*` (the server's,
 * rebuilt on import from each pull request's head). The objects entities
 * name that must survive (pull request heads and bases, reviewed commits,
 * release tags) each get a synthetic ref, `<prefix><oid>`, under a prefix
 * no stored ref collides with. Synthetic refs exist only in the archive;
 * an import never installs them.
 */

import { MAX_REPORTED_ERRORS } from "./format.js";

export interface BundleRef {
  readonly name: string;
  /** Lower-case hex. */
  readonly oid: string;
}

export const SYNTHETIC_PREFIX_BASE = "refs/fyrden-export/";
const SYNTHETIC_STEM = "refs/fyrden-export";
const PREFIX_PATTERN = /^refs\/fyrden-export(?:-[1-9][0-9]*)?\/$/;
const OID = /^[0-9a-f]{40}$/;
const PULL_REFS = "refs/pull/";

export type GitState = "bundle" | "empty";
/** `branch`: HEAD names a ref the bundle holds; `unborn`: one it does not; `none`: no default branch. */
export type HeadState = "branch" | "unborn" | "none";

/** ASCII case folded, as a case-insensitive file system compares names. */
const fold = (name: string) => name.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** Whether `name` is in the namespace `prefix` names, or is its parent (a directory/file conflict). */
function inNamespace(prefix: string, name: string): boolean {
  const folded = fold(name);
  return folded.startsWith(prefix) || folded === prefix.slice(0, -1);
}

/**
 * The first of `refs/fyrden-export/`, `refs/fyrden-export-1/`, … that no
 * name collides with, ignoring ASCII case: none inside it, none equal to
 * it without its slash. Each name blocks at most one candidate, so the
 * search ends within `names + 1` tries; it depends only on the names.
 */
export function chooseSyntheticPrefix(names: Iterable<string>): string {
  const blocked = new Set<number>();
  for (const name of names) {
    const folded = fold(name);
    if (!folded.startsWith(SYNTHETIC_STEM)) continue;
    const rest = folded.slice(SYNTHETIC_STEM.length);
    if (rest === "" || rest.startsWith("/")) blocked.add(0);
    else {
      const numbered = /^-([1-9][0-9]{0,15})(?:\/|$)/.exec(rest);
      if (numbered) blocked.add(Number(numbered[1]));
    }
  }
  let n = 0;
  while (blocked.has(n)) n++;
  return n === 0 ? SYNTHETIC_PREFIX_BASE : `${SYNTHETIC_STEM}-${n}/`;
}

const byName = (a: BundleRef, b: BundleRef) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

export interface BundlePlan {
  readonly state: GitState;
  readonly head: HeadState;
  readonly prefix: string;
  /** The stored refs that round-trip, by name. */
  readonly refs: readonly BundleRef[];
  /** One per required object present, by oid. */
  readonly synthetic: readonly BundleRef[];
  /** Required objects already gone, by oid. */
  readonly missing: readonly string[];
  /** What the bundle header lists: `HEAD` (when it names a held branch), the refs, the synthetic refs; empty for `empty`. */
  readonly header: readonly BundleRef[];
}

function checkOid(oid: string): string {
  if (!OID.test(oid)) throw new RangeError(`not a lower-case hex object id: ${oid}`);
  return oid;
}

/**
 * The bundle an exported repository gets, from its stored refs and the
 * objects its entities name: those it must still hold (a pull request's
 * current head and base, a published release's tag and commit), whose
 * absence refuses the export, and historical ones (earlier heads, merge
 * results, reviewed and commented commits), which may already be gone.
 */
export function planBundleRefs(input: {
  readonly storedRefs: readonly BundleRef[];
  readonly defaultBranch: string | null;
  readonly mustHave: Iterable<string>;
  readonly historical: Iterable<string>;
  /** Whether the repository still holds an object. */
  readonly holds: (oid: string) => boolean;
}):
  | ({ readonly ok: true } & BundlePlan)
  | {
      readonly ok: false;
      readonly code: "required_object_missing";
      readonly oids: readonly string[];
    } {
  const refs = input.storedRefs
    .filter((ref) => !ref.name.startsWith(PULL_REFS))
    .map((ref) => ({ name: ref.name, oid: checkOid(ref.oid) }))
    .sort(byName);
  const prefix = chooseSyntheticPrefix(refs.map((ref) => ref.name));
  const mustHave = new Set([...input.mustHave].map(checkOid));
  const required = [...new Set([...mustHave, ...[...input.historical].map(checkOid)])].sort();
  const synthetic: BundleRef[] = [];
  const missing: string[] = [];
  const absent: string[] = [];
  for (const oid of required)
    if (input.holds(oid)) synthetic.push({ name: `${prefix}${oid}`, oid });
    else if (mustHave.has(oid)) absent.push(oid);
    else missing.push(oid);
  if (absent.length > 0) return { ok: false, code: "required_object_missing", oids: absent };
  const branch = refs.find((ref) => ref.name === input.defaultBranch);
  const head: HeadState = input.defaultBranch === null ? "none" : branch ? "branch" : "unborn";
  const state: GitState = refs.length + synthetic.length === 0 ? "empty" : "bundle";
  const header =
    state === "empty"
      ? []
      : [...(branch ? [{ name: "HEAD", oid: branch.oid }] : []), ...refs, ...synthetic];
  return { ok: true, state, head, prefix, refs, synthetic, missing, header };
}

export type BundleRefErrorCode =
  | "prefix"
  | "state"
  | "duplicate_ref"
  | "pull_ref"
  | "ref_count"
  | "synthetic_mismatch"
  | "missing_not_allowed"
  | "head"
  | "ref_name";

export interface BundleRefError {
  readonly code: BundleRefErrorCode;
  readonly ref?: string;
}

/** What the manifest says of a repository's git state. */
export interface ManifestGit {
  readonly state: GitState;
  readonly head: HeadState;
  /** Round-tripped refs the header lists, `HEAD` and synthetic refs aside. */
  readonly refs: number;
  readonly syntheticPrefix: string;
  readonly syntheticRefs: number;
}

/**
 * Whether a bundle's header is the one its repository's manifest entry
 * and entities call for: objects declared missing only among the
 * historical ones its entities name, never one they must hold; synthetic
 * refs exactly one per named object not declared missing, each named for
 * and pointing at it; the declared
 * number of other refs, none of them `refs/pull/` or in the synthetic
 * namespace; `HEAD` exactly when the default branch is held, at its oid.
 * Empty when it is; the bundle reader checks the objects themselves.
 */
export function checkBundleRefs(input: {
  readonly git: ManifestGit;
  readonly defaultBranch: string | null;
  readonly header: readonly BundleRef[];
  /** The objects the repository's validated entities name: those it must hold, and historical ones. */
  readonly mustHave: ReadonlySet<string>;
  readonly historical: ReadonlySet<string>;
  readonly missing: ReadonlySet<string>;
  /** Git's ref-name rule, as the destination's ref store applies it. */
  readonly isValidRefName: (name: string) => boolean;
}): BundleRefError[] {
  const { git, defaultBranch, header, mustHave, historical, missing, isValidRefName } = input;
  const required = new Set([...mustHave, ...historical]);
  const found: BundleRefError[] = [];
  const errors = {
    push(error: BundleRefError) {
      if (found.length < MAX_REPORTED_ERRORS) found.push(error);
    },
  };
  if (defaultBranch !== null && !isValidRefName(defaultBranch))
    errors.push({ code: "ref_name", ref: defaultBranch });
  if (!PREFIX_PATTERN.test(git.syntheticPrefix)) errors.push({ code: "prefix" });
  const names = new Set<string>();
  for (const ref of header) {
    if (names.has(ref.name)) errors.push({ code: "duplicate_ref", ref: ref.name });
    names.add(ref.name);
    if (ref.name !== "HEAD" && !isValidRefName(ref.name))
      errors.push({ code: "ref_name", ref: ref.name });
  }
  for (const oid of missing)
    if (!historical.has(oid) || mustHave.has(oid))
      errors.push({ code: "missing_not_allowed", ref: oid });
  if (git.state === "empty" && (header.length > 0 || git.refs !== 0 || git.syntheticRefs !== 0))
    errors.push({ code: "state" });
  if (git.state === "bundle" && header.length === 0) errors.push({ code: "state" });

  let headRef: BundleRef | undefined;
  const refs = new Map<string, string>();
  const synthetic = new Set<string>();
  for (const ref of header) {
    if (ref.name === "HEAD") headRef = ref;
    else if (ref.name.startsWith(PULL_REFS)) errors.push({ code: "pull_ref", ref: ref.name });
    else if (inNamespace(fold(git.syntheticPrefix), ref.name)) {
      const tail = ref.name.slice(git.syntheticPrefix.length);
      const ok =
        ref.name.startsWith(git.syntheticPrefix) &&
        tail === ref.oid &&
        OID.test(ref.oid) &&
        required.has(ref.oid) &&
        !missing.has(ref.oid);
      if (!ok) errors.push({ code: "synthetic_mismatch", ref: ref.name });
      else synthetic.add(ref.oid);
    } else refs.set(ref.name, ref.oid);
  }
  if (refs.size !== git.refs) errors.push({ code: "ref_count" });
  let expected = 0;
  for (const oid of required) if (!missing.has(oid)) expected++;
  if (synthetic.size !== expected || git.syntheticRefs !== expected)
    errors.push({ code: "synthetic_mismatch" });

  const branchOid = defaultBranch === null ? undefined : refs.get(defaultBranch);
  const head: HeadState = defaultBranch === null ? "none" : branchOid ? "branch" : "unborn";
  if (git.head !== head || (head === "branch" ? headRef?.oid !== branchOid : headRef !== undefined))
    errors.push({ code: "head" });
  return found;
}
