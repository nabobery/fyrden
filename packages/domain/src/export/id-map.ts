import { isId } from "../ids.js";
import { principalTypeOf } from "../principals/principal.js";

/*
 * Mapping what an import reads to what it writes. A source is named by a
 * key that does not depend on anything the destination allocates, so an
 * import that stops and resumes finds its bindings again; a binding is
 * injective within its kind and scope, so two sources never become one.
 */

/** A GitHub id as GitHub's API spells it: positive, decimal, no leading zero, at most 20 digits. */
const GITHUB_ID = /^[1-9][0-9]{0,19}$/;

export type ExternalSystem = "fyrden" | "github";

/** An id that is a principal's: `usr_`, `org_`, `agt_` or `ins_` and a ULID. */
export function isPrincipalId(value: string): boolean {
  return isId(value) && principalTypeOf(value) !== undefined;
}

/**
 * The id an author gets on the destination when no principal there is
 * theirs: never a principal's id (`ext` is not an id prefix, so
 * `isId` and `principalTypeOf` refuse it), never the importer's, the same
 * for the same author on every run, and at most 64 characters.
 */
export function externalAuthorId(source: {
  readonly system: ExternalSystem;
  readonly id: string;
}): string {
  if (source.system === "github") {
    if (!GITHUB_ID.test(source.id)) throw new RangeError("not a canonical GitHub id");
  } else if (!isPrincipalId(source.id)) throw new RangeError("not a principal id");
  return `ext_${source.system}_${source.id}`;
}

/** A fallback's number: positive, decimal, no leading zero; at most the principal count's digits. */
const FALLBACK = /^[1-9][0-9]{0,6}$/;
/** The largest number `FALLBACK` accepts. */
export const MAX_EXTERNAL_AUTHOR_SUFFIX = 9_999_999;
/** A Fyrden principal id's length: a three-letter prefix, `_`, 26 ULID characters. */
const PRINCIPAL_ID_LENGTH = 30;

export function isExternalAuthorId(value: string): boolean {
  const fallbackOk = (rest: string) =>
    rest === "" || (rest.startsWith("_") && FALLBACK.test(rest.slice(1)));
  if (value.startsWith("ext_github_")) {
    const [id = "", k, ...more] = value.slice("ext_github_".length).split("_");
    return more.length === 0 && GITHUB_ID.test(id) && (k === undefined || FALLBACK.test(k));
  }
  if (value.startsWith("ext_fyrden_")) {
    const rest = value.slice("ext_fyrden_".length);
    return (
      isPrincipalId(rest.slice(0, PRINCIPAL_ID_LENGTH)) &&
      fallbackOk(rest.slice(PRINCIPAL_ID_LENGTH))
    );
  }
  return false;
}

/** The author external id `value` was made from (usual or numbered); null when it is not one. */
export function externalAuthorSource(
  value: string,
): { readonly system: ExternalSystem; readonly id: string } | null {
  if (!isExternalAuthorId(value)) return null;
  if (value.startsWith("ext_github_"))
    return { system: "github", id: value.slice("ext_github_".length).split("_")[0] as string };
  const start = "ext_fyrden_".length;
  return { system: "fyrden", id: value.slice(start, start + PRINCIPAL_ID_LENGTH) };
}

/**
 * The external id an unmatched author gets on a destination where some of
 * them are taken: the usual one, else the first of `<usual>_1`, `<usual>_2`,
 * … up to `MAX_EXTERNAL_AUTHOR_SUFFIX` that is free; a RangeError when none
 * is. An archive can hold a principal and, from an earlier round trip, the
 * external author made from it; the two stay two actors.
 */
export function freeExternalAuthorId(
  source: { readonly system: ExternalSystem; readonly id: string },
  taken: ReadonlySet<string>,
): string {
  return firstFreeNumbered(externalAuthorId(source), taken, MAX_EXTERNAL_AUTHOR_SUFFIX);
}

export function firstFreeNumbered(usual: string, taken: ReadonlySet<string>, last: number): string {
  if (!taken.has(usual)) return usual;
  for (let k = 1; k <= last; k++) if (!taken.has(`${usual}_${k}`)) return `${usual}_${k}`;
  throw new RangeError(`every numbered id up to ${usual}_${last} is taken`);
}

/** Where a repository-local id comes from: a repository of a Fyrden archive, or a GitHub repository. */
export type SourceScope =
  | { readonly system: "fyrden"; readonly repo: string }
  | { readonly system: "github"; readonly repo: string };

export const LOCAL_KINDS = [
  "subject",
  "label",
  "milestone",
  "comment",
  "review",
  "thread",
  "reviewComment",
  "release",
  "asset",
] as const;
export type LocalKind = (typeof LOCAL_KINDS)[number];

/**
 * What a reference names in the source. Fyrden's repository-local ids are
 * positive integers; GitHub's ids are canonical decimal strings, never
 * JavaScript numbers (which lose digits past 2^53).
 */
export type SourceRef =
  | { readonly kind: "principal"; readonly system: ExternalSystem; readonly id: string }
  | { readonly kind: "repo"; readonly scope: SourceScope }
  | { readonly kind: LocalKind; readonly scope: SourceScope; readonly local: number | string };

export type SourceKind = SourceRef["kind"];

function scopeText(scope: SourceScope): string {
  if (scope.system === "fyrden" ? !isId(scope.repo, "rep") : !GITHUB_ID.test(scope.repo))
    throw new RangeError(`not a ${scope.system} repository id`);
  return `${scope.system}:${scope.repo}`;
}

function localText(system: ExternalSystem, local: number | string): string {
  if (
    system === "fyrden"
      ? !(Number.isSafeInteger(local) && (local as number) > 0)
      : !(typeof local === "string" && GITHUB_ID.test(local))
  )
    throw new RangeError(`not a ${system} local id`);
  return String(local);
}

/** The canonical key of a source reference: `<kind>|<scope>|<local>`. */
export function sourceKey(ref: SourceRef): string {
  switch (ref.kind) {
    case "principal": {
      const ok =
        ref.system === "github"
          ? GITHUB_ID.test(ref.id)
          : isPrincipalId(ref.id) || isExternalAuthorId(ref.id);
      if (!ok) throw new RangeError(`not a ${ref.system} principal id`);
      return `principal|${ref.system}|${ref.id}`;
    }
    case "repo":
      return `repo|${scopeText(ref.scope)}`;
    default:
      return `${ref.kind}|${scopeText(ref.scope)}|${localText(ref.scope.system, ref.local)}`;
  }
}

/** The reference a key names, or undefined when it is not a canonical key. */
export function parseSourceKey(key: string): SourceRef | undefined {
  const parts = key.split("|");
  const [kind, scope, local] = parts;
  try {
    let ref: SourceRef;
    if (kind === "principal" && parts.length === 3 && (scope === "fyrden" || scope === "github"))
      ref = { kind, system: scope, id: local as string };
    else {
      const colon = scope?.indexOf(":") ?? -1;
      const system = scope?.slice(0, colon);
      if (colon < 0 || (system !== "fyrden" && system !== "github")) return undefined;
      const parsedScope: SourceScope = { system, repo: (scope as string).slice(colon + 1) };
      if (kind === "repo" && parts.length === 2) ref = { kind, scope: parsedScope };
      else if ((LOCAL_KINDS as readonly string[]).includes(kind as string) && parts.length === 3)
        ref = {
          kind: kind as LocalKind,
          scope: parsedScope,
          local: system === "fyrden" ? Number(local) : (local as string),
        };
      else return undefined;
    }
    return sourceKey(ref) === key ? ref : undefined;
  } catch {
    return undefined;
  }
}

export type IdMapRefusal = "rebound" | "not_injective" | "invalid_destination" | "invalid_key";

function validDestination(kind: SourceKind, value: unknown): boolean {
  switch (kind) {
    case "principal":
      return typeof value === "string" && (isPrincipalId(value) || isExternalAuthorId(value));
    case "repo":
      return typeof value === "string" && isId(value, "rep");
    default:
      return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
  }
}

/** Where injectivity is judged: per kind, and per source repository for repository-local kinds. */
function injectivityScope(key: string): string {
  const parts = key.split("|");
  return parts[0] === "principal" || parts[0] === "repo"
    ? (parts[0] as string)
    : `${parts[0]}|${parts[1]}`;
}

export type Destination = string | number;

export class IdMap {
  readonly #forward = new Map<string, Destination>();
  /** `<injectivity scope>|<destination>` to the source key bound to it. */
  readonly #reverse = new Map<string, string>();

  bind(ref: SourceRef, destination: Destination): { ok: true } | { ok: false; code: IdMapRefusal } {
    let key: string;
    try {
      key = sourceKey(ref);
    } catch {
      return { ok: false, code: "invalid_key" };
    }
    return this.#bindKey(key, ref.kind, destination);
  }

  #bindKey(
    key: string,
    kind: SourceKind,
    destination: Destination,
  ): { ok: true } | { ok: false; code: IdMapRefusal } {
    if (!validDestination(kind, destination)) return { ok: false, code: "invalid_destination" };
    const bound = this.#forward.get(key);
    if (bound !== undefined)
      return bound === destination ? { ok: true } : { ok: false, code: "rebound" };
    const reverseKey = `${injectivityScope(key)}|${destination}`;
    if (this.#reverse.has(reverseKey)) return { ok: false, code: "not_injective" };
    this.#forward.set(key, destination);
    this.#reverse.set(reverseKey, key);
    return { ok: true };
  }

  get(ref: SourceRef): Destination | undefined {
    return this.#forward.get(sourceKey(ref));
  }

  has(key: string): boolean {
    return this.#forward.has(key);
  }

  /** Every binding, in the order made: what an import persists and reloads. */
  entries(): (readonly [string, Destination])[] {
    return [...this.#forward];
  }

  /** A map rebuilt from persisted bindings, each checked as when it was made. */
  static fromEntries(
    entries: Iterable<readonly [string, Destination]>,
  ): { ok: true; map: IdMap } | { ok: false; code: IdMapRefusal; key: string } {
    const map = new IdMap();
    for (const [key, destination] of entries) {
      const ref = parseSourceKey(key);
      if (!ref) return { ok: false, code: "invalid_key", key };
      const bound = map.#bindKey(key, ref.kind, destination);
      if (!bound.ok) return { ok: false, code: bound.code, key };
    }
    return { ok: true, map };
  }
}

/** The keys of `refs` with no binding, each once, in first-seen order. */
export function missingMappings(map: IdMap, refs: Iterable<SourceRef>): string[] {
  const missing = new Set<string>();
  for (const ref of refs) {
    const key = sourceKey(ref);
    if (!map.has(key)) missing.add(key);
  }
  return [...missing];
}

function compareLocal(a: number | string, b: number | string): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * Neighbouring bindings of one repository-local kind and scope whose
 * destinations are not in their sources' order, as pairs of source keys.
 * Reviews need none: which review stands, and which ones a retarget's
 * cutoff leaves out, follow review id order.
 */
export function orderViolations(
  map: IdMap,
  kind: LocalKind,
  scope: SourceScope,
): [string, string][] {
  const prefix = `${kind}|${scopeText(scope)}|`;
  const bound: { key: string; local: number | string; destination: number }[] = [];
  for (const [key, destination] of map.entries()) {
    if (!key.startsWith(prefix)) continue;
    const ref = parseSourceKey(key);
    if (ref && "local" in ref)
      bound.push({ key, local: ref.local, destination: destination as number });
  }
  bound.sort((a, b) => compareLocal(a.local, b.local));
  const violations: [string, string][] = [];
  for (let i = 1; i < bound.length; i++) {
    const before = bound[i - 1] as (typeof bound)[number];
    const after = bound[i] as (typeof bound)[number];
    if (before.destination >= after.destination) violations.push([before.key, after.key]);
  }
  return violations;
}
