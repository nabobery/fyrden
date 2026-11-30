/*
 * Which refs may deploy to an environment: its deployment branch and tag
 * policy (verified: https://docs.github.com/en/rest/deployments/branch-policies
 * and https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments).
 */
import { type Ruleset, type RuleType, refPatternMatches } from "../rulesets/ruleset.js";
import type { BranchPolicy } from "./environments.js";

type Token =
  | { readonly kind: "char"; readonly char: string }
  | { readonly kind: "one" }
  | { readonly kind: "star" }
  | { readonly kind: "dirs" }
  | {
      readonly kind: "class";
      readonly negated: boolean;
      readonly ranges: readonly (readonly [number, number])[];
    }
  | { readonly kind: "never" };

function classAt(p: readonly string[], at: number): { token: Token; end: number } {
  let i = at + 1;
  const negated = p[i] === "!" || p[i] === "^";
  if (negated) i++;
  const ranges: [number, number][] = [];
  const point = (c: string) => c.codePointAt(0) as number;
  while (i < p.length && p[i] !== "]") {
    if (p[i] === "\\" && i + 1 < p.length) i++;
    const lo = p[i] as string;
    let hi = lo;
    if (p[i + 1] === "-" && i + 2 < p.length && p[i + 2] !== "]") {
      i += 2;
      if (p[i] === "\\" && i + 1 < p.length) i++;
      hi = p[i] as string;
    }
    ranges.push([point(lo), point(hi)]);
    i++;
  }
  if (i >= p.length) return { token: { kind: "never" }, end: p.length - 1 };
  return { token: { kind: "class", negated, ranges }, end: i };
}

function tokens(pattern: string): Token[] {
  const p = Array.from(pattern);
  const out: Token[] = [];
  for (let i = 0; i < p.length; i++) {
    const c = p[i] as string;
    if (c === "\\" && i + 1 < p.length) out.push({ kind: "char", char: p[++i] as string });
    else if (c === "?") out.push({ kind: "one" });
    else if (c === "*") {
      const atSegmentStart = i === 0 || p[i - 1] === "/";
      if (atSegmentStart && p[i + 1] === "*" && p[i + 2] === "/") {
        out.push({ kind: "dirs" });
        i += 2;
      } else {
        while (p[i + 1] === "*") i++;
        out.push({ kind: "star" });
      }
    } else if (c === "[") {
      const cls = classAt(p, i);
      out.push(cls.token);
      i = cls.end;
    } else out.push({ kind: "char", char: c });
  }
  return out;
}

/**
 * Whether a branch or tag name (without `refs/heads/` or `refs/tags/`)
 * matches a deployment policy's name pattern, as Ruby's `File.fnmatch` with
 * `File::FNM_PATHNAME` reads it (GitHub: "Wildcard characters will not match
 * `/`", verified above; Ruby's rules verified:
 * https://github.com/ruby/ruby/blob/master/dir.c): `*` any run and `?` any
 * one character, neither matching `/`; exactly `**` then `/` at the start of a
 * segment, zero or more whole segments (other runs of stars are one `*`);
 * `[...]` a class (`[!...]` or `[^...]` negated) ending at its first `]`, never
 * matching `/`, matching nothing when unclosed; `\` the next character
 * itself. Both are read by Unicode character. Unverified: whether GitHub sets
 * `FNM_DOTMATCH`; a leading `.` is matched like any character here. The
 * reached positions are carried token by token, so the work is at most the
 * pattern's length times the name's.
 */
export function deploymentPatternMatches(pattern: string, ref: string): boolean {
  const name = Array.from(ref);
  const n = name.length;
  let reach = new Uint8Array(n + 1);
  reach[0] = 1;
  for (const token of tokens(pattern)) {
    const next = new Uint8Array(n + 1);
    let any = false;
    if (token.kind === "star") {
      let open = false;
      for (let at = 0; at <= n; at++) {
        if (reach[at]) open = true;
        if (open) {
          next[at] = 1;
          any = true;
        }
        if (name[at] === "/") open = false;
      }
    } else if (token.kind === "dirs") {
      let open = false;
      for (let at = 0; at <= n; at++) {
        if (reach[at] && (at === 0 || name[at - 1] === "/")) open = true;
        if (open && (at === 0 || name[at - 1] === "/")) {
          next[at] = 1;
          any = true;
        }
      }
    } else {
      for (let at = 0; at < n; at++) {
        if (!reach[at]) continue;
        const c = name[at] as string;
        const point = c.codePointAt(0) as number;
        const fits =
          token.kind === "char"
            ? c === token.char
            : token.kind === "one"
              ? c !== "/"
              : token.kind === "class" &&
                c !== "/" &&
                token.ranges.some(
                  ([lo, hi]) => point === lo || point === hi || (point > lo && point < hi),
                ) !== token.negated;
        if (fits) {
          next[at + 1] = 1;
          any = true;
        }
      }
    }
    if (!any) return false;
    reach = next;
  }
  return reach[n] === 1;
}

/**
 * Rules that can refuse an update or a deletion of a branch: a branch an
 * active ruleset covers with one of them counts as protected for a
 * deployment policy. `creation` refuses neither.
 */
const PROTECTING: ReadonlySet<RuleType> = new Set<RuleType>([
  "update",
  "deletion",
  "non_fast_forward",
  "pull_request",
  "required_status_checks",
  "required_signatures",
  "require_up_to_date",
]);

/** Whether a ruleset protects branches for a deployment policy: active, for every principal type, with a protecting rule. */
const protects = (ruleset: Ruleset) =>
  ruleset.enforcement === "active" &&
  ruleset.target === "branch" &&
  ruleset.actor_types === undefined &&
  ruleset.rules.some((r) => PROTECTING.has(r.type));

/**
 * Whether branch `name` (its short name) counts as protected for a
 * "protected branches only" policy: an active branch ruleset that applies to
 * every principal type covers it and holds a rule that can refuse an update
 * or a deletion.
 */
export function deploymentProtectedBranch(
  rulesets: readonly Ruleset[],
  name: string,
  defaultBranch: string | null,
): boolean {
  const ref = `refs/heads/${name}`;
  const matches = (p: string) => refPatternMatches(p, ref, "branch", defaultBranch);
  return rulesets.some(
    (r) =>
      protects(r) &&
      r.conditions.ref_name.include.some(matches) &&
      !r.conditions.ref_name.exclude.some(matches),
  );
}

/**
 * Whether any ruleset could protect a branch. With none, GitHub's fallback
 * lets every branch through a protected-branches policy. Read from the
 * rulesets alone: one whose patterns match no branch that exists still
 * counts (stricter than GitHub, which looks at the branches).
 */
export function anyDeploymentProtection(rulesets: readonly Ruleset[]): boolean {
  return rulesets.some(protects);
}

/**
 * What a job's deployment is checked against: the branch or tag of its run,
 * or a pull request's head ref, which is neither.
 */
export type DeploymentSubject =
  | { readonly kind: "branch" | "tag"; readonly name: string }
  | { readonly kind: "pull"; readonly ref: string };

/**
 * A run's subject, from its `github.ref`, which records it per trigger: the
 * branch or tag pushed, a pull request's `refs/pull/<n>/head` (GitHub checks
 * its merge ref, which Fyrden does not have), the default branch for
 * `pull_request_target` and a schedule, the chosen ref for a dispatch. A
 * re-run keeps the run's context, so its original ref.
 */
export function deploymentSubject(ref: string): DeploymentSubject {
  if (ref.startsWith("refs/heads/"))
    return { kind: "branch", name: ref.slice("refs/heads/".length) };
  if (ref.startsWith("refs/tags/")) return { kind: "tag", name: ref.slice("refs/tags/".length) };
  return { kind: "pull", ref };
}

export interface DeploymentFacts {
  /** The environment's patterns, for a `custom` policy. */
  readonly patterns: readonly { readonly pattern: string; readonly kind: "branch" | "tag" }[];
  /** Whether the subject's branch counts as protected now (`deploymentProtectedBranch`). */
  readonly protectedBranch: boolean;
  /** Whether any branch counts as protected now (`anyDeploymentProtection`). */
  readonly anyProtected: boolean;
}

/**
 * Whether a job of `subject` may run in an environment of `policy`. A pull
 * request's head ref passes only `all`: it is neither a protected branch nor
 * a name a branch or tag pattern is written for.
 */
export function deploymentAllowed(
  policy: BranchPolicy,
  subject: DeploymentSubject,
  facts: DeploymentFacts,
): boolean {
  if (policy === "all") return true;
  if (subject.kind === "pull") return false;
  if (policy === "protected")
    return subject.kind === "branch" && (facts.protectedBranch || !facts.anyProtected);
  return facts.patterns.some(
    (p) => p.kind === subject.kind && deploymentPatternMatches(p.pattern, subject.name),
  );
}
