import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  branchPolicyOf,
  branchPolicyOut,
  deploymentPattern,
  environmentName,
  MAX_ENVIRONMENT_NAME_LENGTH,
} from "../../src/ci/environments.js";

describe("environmentName", () => {
  it("keeps the name as given and keys it without case", () => {
    expect(environmentName("Production")).toEqual({ name: "Production", key: "production" });
    expect(environmentName("staging/eu-1")).toEqual({ name: "staging/eu-1", key: "staging/eu-1" });
    expect(environmentName("PRODUCTION")?.key).toBe(environmentName("production")?.key);
  });

  it("refuses empty, padded, control-character and over-long names", () => {
    for (const name of [
      "",
      " prod",
      "prod ",
      "pr\u0000od",
      "pr\nod",
      "pr\u007fod",
      "pr\u0085od",
      "x".repeat(MAX_ENVIRONMENT_NAME_LENGTH + 1),
      ".",
      "..",
      "a\ud800b",
      "\udc00",
    ])
      expect(environmentName(name), JSON.stringify(name)).toBeUndefined();
    expect(environmentName("x".repeat(MAX_ENVIRONMENT_NAME_LENGTH))).toBeDefined();
  });

  it("counts characters, not UTF-16 units, toward the length", () => {
    expect(environmentName("😀".repeat(MAX_ENVIRONMENT_NAME_LENGTH))).toBeDefined();
  });

  it("answers only names a URL path can carry", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 20, unit: "binary" }), (raw) => {
        const parsed = environmentName(raw);
        if (!parsed) return;
        expect(() => encodeURIComponent(parsed.name)).not.toThrow();
        expect([".", ".."]).not.toContain(parsed.name);
      }),
    );
  });

  it("keys names that differ only in case alike, whatever their script", () => {
    for (const [a, b] of [
      ["ΟΣ", "οσ"],
      ["ΟΣ", "ος"],
      ["Straße", "STRASSE"],
      ["ẞ", "ß"],
      ["ẞ", "ss"],
    ] as const)
      expect(environmentName(a)?.key, `${a} ${b}`).toBe(environmentName(b)?.key);
  });

  it("keys canonically equivalent spellings alike", () => {
    const composed = environmentName("café");
    const decomposed = environmentName("café");
    expect(decomposed?.key).toBe(composed?.key);
    expect(decomposed?.name).toBe(composed?.name);
  });

  it("answers a key that is its own key, for any name it accepts", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 40, unit: "grapheme" }), (raw) => {
        const parsed = environmentName(raw);
        if (!parsed) return;
        expect(environmentName(parsed.name)).toEqual(parsed);
        expect(environmentName(parsed.key)?.key).toBe(parsed.key);
      }),
    );
  });
});

describe("branchPolicyOf", () => {
  it("reads GitHub's object: null for all, one flag for protected or custom", () => {
    expect(branchPolicyOf(null)).toBe("all");
    expect(branchPolicyOf(undefined)).toBe("all");
    expect(branchPolicyOf({ protected_branches: true, custom_branch_policies: false })).toBe(
      "protected",
    );
    expect(branchPolicyOf({ protected_branches: false, custom_branch_policies: true })).toBe(
      "custom",
    );
  });

  it("refuses both flags alike, as GitHub does", () => {
    expect(
      branchPolicyOf({ protected_branches: true, custom_branch_policies: true }),
    ).toBeUndefined();
    expect(
      branchPolicyOf({ protected_branches: false, custom_branch_policies: false }),
    ).toBeUndefined();
  });

  it("answers back what it reads", () => {
    for (const policy of ["all", "protected", "custom"] as const)
      expect(branchPolicyOf(branchPolicyOut(policy))).toBe(policy);
  });
});

describe("deploymentPattern", () => {
  it("takes a branch or tag name pattern up to 255 characters", () => {
    expect(deploymentPattern("release/*")).toBe("release/*");
    expect(deploymentPattern("v*.*")).toBe("v*.*");
    expect(deploymentPattern("x".repeat(255))).toBeDefined();
  });

  it("refuses empty, over-long and control-character patterns", () => {
    for (const p of ["", "x".repeat(256), "a\u0000", "a\tb", "a\ud800"])
      expect(deploymentPattern(p), JSON.stringify(p)).toBeUndefined();
  });
});
