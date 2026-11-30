import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  effectiveRetentionDays,
  keptRetentionDays,
  MAX_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
  type RetentionLevels,
  retentionCeiling,
} from "../../src/ci/retention.js";

const days = fc.integer({ min: MIN_RETENTION_DAYS, max: MAX_RETENTION_DAYS });
const levels: fc.Arbitrary<RetentionLevels> = fc.record({
  deployment: days,
  org: fc.option(days, { nil: null }),
  repo: fc.option(days, { nil: null }),
});

describe("effectiveRetentionDays", () => {
  it("is the deployment's value when neither the organization nor the repository sets one", () => {
    fc.assert(
      fc.property(days, (deployment) => {
        expect(effectiveRetentionDays({ deployment, org: null, repo: null })).toBe(deployment);
      }),
    );
  });

  it("never passes the deployment's value, nor the organization's when it sets one", () => {
    fc.assert(
      fc.property(levels, (l) => {
        const kept = effectiveRetentionDays(l);
        expect(kept).toBeLessThanOrEqual(l.deployment);
        if (l.org !== null) expect(kept).toBeLessThanOrEqual(l.org);
        expect(kept).toBeGreaterThanOrEqual(MIN_RETENTION_DAYS);
      }),
    );
  });

  it("is the nearest level's value whenever that value is within the levels above it", () => {
    fc.assert(
      fc.property(levels, (l) => {
        const nearest = l.repo ?? l.org;
        if (nearest !== null && nearest <= retentionCeiling(l.repo === null ? "org" : "repo", l))
          expect(effectiveRetentionDays(l)).toBe(nearest);
      }),
    );
  });

  it("is the repository's ceiling when the repository's value is past it", () => {
    fc.assert(
      fc.property(levels, (l) => {
        const ceiling = retentionCeiling("repo", l);
        if (l.repo !== null && l.repo > ceiling) expect(effectiveRetentionDays(l)).toBe(ceiling);
      }),
    );
  });

  it("never grows when any level is lowered", () => {
    fc.assert(
      fc.property(levels, fc.constantFrom("deployment", "org", "repo"), days, (l, key, lower) => {
        const current = l[key];
        if (current === null || lower > current) return;
        expect(effectiveRetentionDays({ ...l, [key]: lower })).toBeLessThanOrEqual(
          effectiveRetentionDays(l),
        );
      }),
    );
  });
});

describe("retentionCeiling", () => {
  it("is the deployment's value for an organization, and the organization's effective value for a repository", () => {
    fc.assert(
      fc.property(levels, (l) => {
        expect(retentionCeiling("org", l)).toBe(l.deployment);
        expect(retentionCeiling("repo", l)).toBe(effectiveRetentionDays({ ...l, repo: null }));
      }),
    );
  });
});

describe("keptRetentionDays", () => {
  it("is a run's snapshot while the deployment's value is not lower, else the deployment's", () => {
    fc.assert(
      fc.property(days, days, (snapshot, deployment) => {
        expect(keptRetentionDays(snapshot, deployment)).toBe(Math.min(snapshot, deployment));
      }),
    );
  });

  it("follows the deployment's value for a run without a snapshot", () => {
    fc.assert(
      fc.property(days, (deployment) => {
        expect(keptRetentionDays(null, deployment)).toBe(deployment);
      }),
    );
  });

  it("keeps a run created under every level no longer than any level was then", () => {
    fc.assert(
      fc.property(levels, days, (l, later) => {
        const kept = keptRetentionDays(effectiveRetentionDays(l), later);
        expect(kept).toBeLessThanOrEqual(later);
        expect(kept).toBeLessThanOrEqual(effectiveRetentionDays(l));
      }),
    );
  });
});
