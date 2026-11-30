import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  deploymentAllowed,
  deploymentPatternMatches,
  deploymentProtectedBranch,
  deploymentSubject,
} from "../../src/ci/deployment-policy.js";
import type { Ruleset } from "../../src/rulesets/ruleset.js";

const segment = fc.stringMatching(/^[a-z0-9._-]{1,6}$/);
const refName = fc.array(segment, { minLength: 1, maxLength: 4 }).map((s) => s.join("/"));
const escapePattern = (s: string) => s.replace(/[*?[\]\\]/g, (c) => `\\${c}`);

describe("deploymentPatternMatches", () => {
  it("matches GitHub's examples: wildcards do not match /", () => {
    expect(deploymentPatternMatches("release/*/*", "release/1/x")).toBe(true);
    expect(deploymentPatternMatches("release/*/*", "release/1")).toBe(false);
    expect(deploymentPatternMatches("release/*", "release/1/x")).toBe(false);
    expect(deploymentPatternMatches("*", "main")).toBe(true);
    expect(deploymentPatternMatches("*", "feature/a")).toBe(false);
    expect(deploymentPatternMatches("v?.*", "v1.2")).toBe(true);
    expect(deploymentPatternMatches("v?.*", "v10.2")).toBe(false);
  });

  it("matches directories recursively with **/, and reads any other ** as *", () => {
    expect(deploymentPatternMatches("**/prod", "prod")).toBe(true);
    expect(deploymentPatternMatches("**/prod", "a/b/prod")).toBe(true);
    expect(deploymentPatternMatches("release/**/final", "release/final")).toBe(true);
    expect(deploymentPatternMatches("release/**/final", "release/a/b/final")).toBe(true);
    expect(deploymentPatternMatches("release/**", "release/a")).toBe(true);
    expect(deploymentPatternMatches("release/**", "release/a/b")).toBe(false);
    // Only exactly `**/` is recursive: more stars are one `*`.
    expect(deploymentPatternMatches("***/prod", "a/b/prod")).toBe(false);
    expect(deploymentPatternMatches("***/prod", "a/prod")).toBe(true);
  });

  it("takes character classes, negated ones and escapes", () => {
    expect(deploymentPatternMatches("v[0-9]", "v7")).toBe(true);
    expect(deploymentPatternMatches("v[0-9]", "vx")).toBe(false);
    expect(deploymentPatternMatches("v[!0-9]", "vx")).toBe(true);
    // A reversed range matches its two ends, as Ruby's `bracket` does.
    expect(deploymentPatternMatches("release-[z-a]", "release-a")).toBe(true);
    expect(deploymentPatternMatches("release-[z-a]", "release-z")).toBe(true);
    expect(deploymentPatternMatches("release-[z-a]", "release-m")).toBe(false);
    expect(deploymentPatternMatches("v[^0-9]", "v7")).toBe(false);
    expect(deploymentPatternMatches("a[/]b", "a/b")).toBe(false);
    expect(deploymentPatternMatches("a\\*", "a*")).toBe(true);
    expect(deploymentPatternMatches("a\\*", "ab")).toBe(false);
    // As Ruby's `bracket`: a class ends at the first `]`, so `[]` matches nothing, and an
    // unclosed class matches nothing either.
    expect(deploymentPatternMatches("[]a]", "a")).toBe(false);
    expect(deploymentPatternMatches("[]a]", "]")).toBe(false);
    expect(deploymentPatternMatches("a[b", "a[b")).toBe(false);
    expect(deploymentPatternMatches("a[b", "ab")).toBe(false);
  });

  it("steps through characters, not UTF-16 units", () => {
    expect(deploymentPatternMatches("release/?", "release/😀")).toBe(true);
    expect(deploymentPatternMatches("release/??", "release/😀")).toBe(false);
    expect(deploymentPatternMatches("release/[😀]", "release/😀")).toBe(true);
    expect(deploymentPatternMatches("release/[😀-🙏]", "release/🙂")).toBe(true);
    expect(deploymentPatternMatches("*", "😀😀")).toBe(true);
  });

  it("matches a name written as an escaped pattern, and only that name", () => {
    fc.assert(
      fc.property(refName, refName, (a, b) => {
        expect(deploymentPatternMatches(escapePattern(a), a)).toBe(true);
        expect(deploymentPatternMatches(escapePattern(a), b)).toBe(a === b);
      }),
    );
  });

  it("never lets * or ? reach across a /", () => {
    fc.assert(
      fc.property(segment, refName, (head, rest) => {
        expect(deploymentPatternMatches(`${escapePattern(head)}*`, `${head}/${rest}`)).toBe(false);
        expect(
          deploymentPatternMatches(
            `${escapePattern(head)}?${escapePattern(rest)}`,
            `${head}/${rest}`,
          ),
        ).toBe(false);
      }),
    );
  });

  it("matches every name of as many segments with as many *s", () => {
    fc.assert(
      fc.property(fc.array(segment, { minLength: 1, maxLength: 5 }), (segments) => {
        const pattern = segments.map(() => "*").join("/");
        expect(deploymentPatternMatches(pattern, segments.join("/"))).toBe(true);
        expect(deploymentPatternMatches(pattern, [...segments, "x"].join("/"))).toBe(false);
      }),
    );
  });

  it("works in bounded steps on adversarial input", () => {
    const pattern = "*a".repeat(120);
    expect(deploymentPatternMatches(pattern, `${"a".repeat(250)}b`)).toBe(false);
  });
});

const ruleset = (over: Partial<Ruleset> = {}): Ruleset => ({
  id: 1,
  name: "r",
  target: "branch",
  enforcement: "active",
  conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } },
  rules: [{ type: "required_status_checks" }],
  bypass_actors: [],
  ...over,
});

describe("deploymentProtectedBranch", () => {
  it("counts a branch an active ruleset covers with a rule that can refuse an update or deletion", () => {
    for (const type of [
      "update",
      "deletion",
      "non_fast_forward",
      "pull_request",
      "required_status_checks",
      "required_signatures",
      "require_up_to_date",
    ] as const)
      expect(
        deploymentProtectedBranch([ruleset({ rules: [{ type }] })], "main", "main"),
        type,
      ).toBe(true);
  });

  it("does not count creation alone, an evaluated or disabled ruleset, a tag ruleset, or one narrowed by actor type", () => {
    expect(
      deploymentProtectedBranch([ruleset({ rules: [{ type: "creation" }] })], "main", "main"),
    ).toBe(false);
    expect(deploymentProtectedBranch([ruleset({ enforcement: "evaluate" })], "main", "main")).toBe(
      false,
    );
    expect(deploymentProtectedBranch([ruleset({ enforcement: "disabled" })], "main", "main")).toBe(
      false,
    );
    expect(deploymentProtectedBranch([ruleset({ target: "tag" })], "main", "main")).toBe(false);
    expect(deploymentProtectedBranch([ruleset({ actor_types: ["user"] })], "main", "main")).toBe(
      false,
    );
  });

  it("covers only the branches its conditions include and do not exclude", () => {
    const rs = [
      ruleset({
        conditions: {
          ref_name: { include: ["refs/heads/release/*"], exclude: ["refs/heads/release/old"] },
        },
      }),
    ];
    expect(deploymentProtectedBranch(rs, "release/1", "main")).toBe(true);
    expect(deploymentProtectedBranch(rs, "release/old", "main")).toBe(false);
    expect(deploymentProtectedBranch(rs, "main", "main")).toBe(false);
  });
});

describe("deploymentAllowed", () => {
  const facts = { patterns: [], protectedBranch: false, anyProtected: false };

  it("lets every ref deploy under all, a pull request's head included", () => {
    for (const subject of [
      { kind: "branch", name: "x" },
      { kind: "tag", name: "v1" },
      { kind: "pull", ref: "refs/pull/1/head" },
    ] as const)
      expect(deploymentAllowed("all", subject, facts)).toBe(true);
  });

  it("lets only protected branches deploy under protected, every branch when none is protected", () => {
    const branch = { kind: "branch", name: "main" } as const;
    expect(deploymentAllowed("protected", branch, { ...facts, anyProtected: true })).toBe(false);
    expect(
      deploymentAllowed("protected", branch, {
        ...facts,
        anyProtected: true,
        protectedBranch: true,
      }),
    ).toBe(true);
    expect(deploymentAllowed("protected", branch, facts)).toBe(true);
    expect(deploymentAllowed("protected", { kind: "tag", name: "v1" }, facts)).toBe(false);
    expect(deploymentAllowed("protected", { kind: "pull", ref: "refs/pull/1/head" }, facts)).toBe(
      false,
    );
  });

  it("lets refs deploy under custom only when a pattern of their kind matches", () => {
    const patterns = [
      { pattern: "release/*", kind: "branch" },
      { pattern: "v*", kind: "tag" },
    ] as const;
    const custom = (subject: Parameters<typeof deploymentAllowed>[1]) =>
      deploymentAllowed("custom", subject, { ...facts, patterns });
    expect(custom({ kind: "branch", name: "release/1" })).toBe(true);
    expect(custom({ kind: "branch", name: "v1" })).toBe(false);
    expect(custom({ kind: "tag", name: "v1" })).toBe(true);
    expect(custom({ kind: "tag", name: "release/1" })).toBe(false);
    expect(custom({ kind: "pull", ref: "refs/pull/1/head" })).toBe(false);
    expect(deploymentAllowed("custom", { kind: "branch", name: "main" }, facts)).toBe(false);
  });
});

describe("deploymentSubject", () => {
  it("reads the run's ref: a branch, a tag, or anything else as a ref that is neither", () => {
    expect(deploymentSubject("refs/heads/release/1")).toEqual({
      kind: "branch",
      name: "release/1",
    });
    expect(deploymentSubject("refs/tags/v1.2")).toEqual({ kind: "tag", name: "v1.2" });
    expect(deploymentSubject("refs/pull/7/head")).toEqual({
      kind: "pull",
      ref: "refs/pull/7/head",
    });
    expect(deploymentSubject("")).toEqual({ kind: "pull", ref: "" });
  });

  it("answers a branch or tag name that rebuilds the ref it read", () => {
    fc.assert(
      fc.property(fc.constantFrom("refs/heads/", "refs/tags/"), refName, (prefix, name) => {
        const subject = deploymentSubject(`${prefix}${name}`);
        expect(subject.kind === "pull" ? undefined : `${prefix}${subject.name}`).toBe(
          `${prefix}${name}`,
        );
      }),
    );
  });
});
