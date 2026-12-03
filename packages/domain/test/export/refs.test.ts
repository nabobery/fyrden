import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MAX_REPORTED_ERRORS } from "../../src/export/format.js";
import {
  type BundleRef,
  checkBundleRefs,
  chooseSyntheticPrefix,
  planBundleRefs,
  SYNTHETIC_PREFIX_BASE,
} from "../../src/export/refs.js";

const oid = fc.string({
  unit: fc.constantFrom(..."0123456789abcdef"),
  minLength: 40,
  maxLength: 40,
});
const segment = fc.string({
  unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_."),
  minLength: 1,
  maxLength: 12,
});
/** Ref names under refs/: branches, tags, notes, and anything else a store holds. */
const refName = fc.oneof(
  fc.array(segment, { minLength: 1, maxLength: 3 }).map((s) => `refs/heads/${s.join("/")}`),
  fc.array(segment, { minLength: 1, maxLength: 3 }).map((s) => `refs/tags/${s.join("/")}`),
  fc.constant("refs/notes/commits"),
  fc.array(segment, { minLength: 2, maxLength: 4 }).map((s) => `refs/${s.join("/")}`),
  // Names built to collide with the synthetic namespace.
  fc
    .tuple(
      fc.constantFrom("refs/fyrden-export", "Refs/Fyrden-Export", "refs/FYRDEN-EXPORT"),
      segment,
    )
    .map(([p, s]) => `${p}/${s}`),
  fc.integer({ min: 1, max: 5 }).map((n) => `refs/fyrden-export-${n}`),
  fc.constant("refs/fyrden-export"),
);
const storedRefs = fc
  .uniqueArray(fc.tuple(refName, oid), { selector: ([n]) => n, maxLength: 20 })
  .map((rs) => rs.map(([name, o]) => ({ name, oid: o })));

const fold = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
const collides = (prefix: string, name: string) =>
  fold(name).startsWith(fold(prefix)) || fold(name) === fold(prefix.slice(0, -1));

describe("chooseSyntheticPrefix", () => {
  it("starts from the base namespace when nothing collides", () => {
    expect(chooseSyntheticPrefix(["refs/heads/main"])).toBe(SYNTHETIC_PREFIX_BASE);
    expect(SYNTHETIC_PREFIX_BASE).toBe("refs/fyrden-export/");
  });

  it("never collides with a source ref: descendant, folded case, or the bare parent", () => {
    fc.assert(
      fc.property(fc.array(refName, { maxLength: 40 }), (names) => {
        const prefix = chooseSyntheticPrefix(names);
        expect(prefix.endsWith("/")).toBe(true);
        expect(prefix.length).toBeLessThan(40);
        for (const name of names) expect(collides(prefix, name)).toBe(false);
        // Deterministic, and independent of order.
        expect(chooseSyntheticPrefix([...names].reverse())).toBe(prefix);
      }),
    );
  });

  it("finds the first free candidate past many blocked ones in linear time", () => {
    const names = Array.from(
      { length: 20_000 },
      (_, i) => `refs/fyrden-export${i === 0 ? "" : `-${i}`}/x`,
    );
    const started = Date.now();
    expect(chooseSyntheticPrefix(names)).toBe("refs/fyrden-export-20000/");
    expect(Date.now() - started).toBeLessThan(1000);
    expect(chooseSyntheticPrefix(["refs/fyrden-export-01/x", "refs/fyrden-export-1x/y"])).toBe(
      "refs/fyrden-export/",
    );
  });

  it("moves past each blocked candidate", () => {
    expect(chooseSyntheticPrefix(["refs/fyrden-export", "Refs/Fyrden-Export-1/x"])).toBe(
      "refs/fyrden-export-2/",
    );
  });
});

const planned = (input: Parameters<typeof planBundleRefs>[0]) => {
  const plan = planBundleRefs(input);
  if (!plan.ok) throw new Error(`unexpected refusal: ${plan.code}`);
  return plan;
};

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);

describe("planBundleRefs", () => {
  it("round-trips every stored ref but refs/pull/, notes and custom refs included", () => {
    fc.assert(
      fc.property(storedRefs, fc.array(oid, { maxLength: 5 }), (stored, extra) => {
        const withPulls = [...stored, { name: "refs/pull/7/head", oid: A }];
        const plan = planned({
          storedRefs: withPulls,
          defaultBranch: null,
          historical: extra,
          mustHave: [],
          holds: () => true,
        });
        expect(plan.refs).toEqual(
          [...stored].sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0)),
        );
        for (const s of plan.synthetic) {
          expect(s.name).toBe(`${plan.prefix}${s.oid}`);
          for (const r of stored) expect(collides(plan.prefix, r.name)).toBe(false);
        }
        expect(new Set(plan.synthetic.map((s) => s.oid))).toEqual(new Set(extra));
        expect(plan.state).toBe(stored.length + extra.length === 0 ? "empty" : "bundle");
      }),
    );
  });

  it("keeps a repository whose only ref is refs/notes/commits", () => {
    const plan = planned({
      storedRefs: [{ name: "refs/notes/commits", oid: A }],
      defaultBranch: "refs/heads/main",
      mustHave: [],
      historical: [],
      holds: () => true,
    });
    expect(plan).toMatchObject({
      state: "bundle",
      head: "unborn",
      refs: [{ name: "refs/notes/commits", oid: A }],
      synthetic: [],
      header: [{ name: "refs/notes/commits", oid: A }],
    });
  });

  it("is empty with no ref and no root, keeping the default branch and missing objects", () => {
    expect(
      planBundleRefs({
        storedRefs: [{ name: "refs/pull/1/head", oid: A }],
        defaultBranch: "refs/heads/main",
        mustHave: [],
        historical: [B],
        holds: () => false,
      }),
    ).toMatchObject({
      state: "empty",
      head: "unborn",
      refs: [],
      synthetic: [],
      missing: [B],
      header: [],
    });
    expect(
      planBundleRefs({
        storedRefs: [],
        defaultBranch: null,
        mustHave: [],
        historical: [],
        holds: () => true,
      }),
    ).toMatchObject({ state: "empty", head: "none" });
  });

  it("refuses an export missing an object it must hold, and lets a must-have shadow a historical one", () => {
    expect(
      planBundleRefs({
        storedRefs: [{ name: "refs/heads/main", oid: A }],
        defaultBranch: null,
        mustHave: [C],
        historical: [C, D],
        holds: (o) => o === A,
      }),
    ).toEqual({ ok: false, code: "required_object_missing", oids: [C] });
  });

  it("adds HEAD at the default branch's oid, and lists missing objects instead of refs", () => {
    const plan = planned({
      storedRefs: [
        { name: "refs/heads/main", oid: A },
        { name: "refs/tags/v1", oid: B },
      ],
      defaultBranch: "refs/heads/main",
      mustHave: [A, C],
      historical: [C, D, C],
      holds: (o) => o !== D,
    });
    expect(plan.head).toBe("branch");
    expect(plan.missing).toEqual([D]);
    expect(plan.synthetic).toEqual([
      { name: `refs/fyrden-export/${A}`, oid: A },
      { name: `refs/fyrden-export/${C}`, oid: C },
    ]);
    expect(plan.header[0]).toEqual({ name: "HEAD", oid: A });
    expect(plan.header).toHaveLength(5);
  });
});

/** A stand-in for git's ref-name rule, which the caller supplies. */
const valid = (name: string) => name.startsWith("refs/") && !name.includes("..");

describe("checkBundleRefs", () => {
  const stored = [
    { name: "refs/heads/main", oid: A },
    { name: "refs/notes/commits", oid: B },
  ];
  const plan = planned({
    storedRefs: stored,
    defaultBranch: "refs/heads/main",
    mustHave: [C],
    historical: [D],
    holds: (o) => o !== D,
  });
  const git = {
    state: plan.state,
    head: plan.head,
    refs: plan.refs.length,
    syntheticPrefix: plan.prefix,
    syntheticRefs: plan.synthetic.length,
  };
  const check = (header: readonly BundleRef[], g = git, defaultBranch = "refs/heads/main") =>
    checkBundleRefs({
      git: g,
      defaultBranch,
      header,
      mustHave: new Set([C]),
      historical: new Set([D]),
      missing: new Set(plan.missing),
      isValidRefName: valid,
    });

  it("accepts the header the plan made", () => {
    expect(check(plan.header)).toEqual([]);
  });

  it("refuses a synthetic ref substituted with another object", () => {
    const header = plan.header.map((r) =>
      r.oid === C && r.name.startsWith(plan.prefix) ? { name: `${plan.prefix}${A}`, oid: A } : r,
    );
    expect(check(header).map((e) => e.code)).toContain("synthetic_mismatch");
  });

  it("refuses a synthetic ref pointing elsewhere than its name", () => {
    const header = plan.header.map((r) => (r.oid === C ? { ...r, oid: A } : r));
    expect(check(header).map((e) => e.code)).toContain("synthetic_mismatch");
  });

  it("refuses an unrelated synthetic ref and one for an object declared missing", () => {
    expect(check([...plan.header, { name: `${plan.prefix}${B}`, oid: B }]).length).toBeGreaterThan(
      0,
    );
    expect(check([...plan.header, { name: `${plan.prefix}${D}`, oid: D }]).length).toBeGreaterThan(
      0,
    );
  });

  it("refuses refs/pull/, a wrong ref count, a HEAD at another oid, and a disallowed missing object", () => {
    expect(
      check([...plan.header, { name: "refs/pull/1/head", oid: A }]).map((e) => e.code),
    ).toContain("pull_ref");
    expect(
      check(plan.header.filter((r) => r.name !== "refs/notes/commits")).map((e) => e.code),
    ).toContain("ref_count");
    expect(
      check(plan.header.map((r) => (r.name === "HEAD" ? { ...r, oid: B } : r))).map((e) => e.code),
    ).toContain("head");
    expect(check(plan.header.filter((r) => r.name !== "HEAD")).map((e) => e.code)).toContain(
      "head",
    );
    expect(
      checkBundleRefs({
        git,
        defaultBranch: "refs/heads/main",
        header: plan.header,
        mustHave: new Set([C, D]),
        historical: new Set([D]),
        missing: new Set([D]),
        isValidRefName: valid,
      }).map((e) => e.code),
    ).toContain("missing_not_allowed");
    expect(
      checkBundleRefs({
        git,
        defaultBranch: "refs/heads/main",
        header: plan.header,
        mustHave: new Set([C]),
        historical: new Set(),
        missing: new Set([D]),
        isValidRefName: valid,
      }).map((e) => e.code),
    ).toContain("missing_not_allowed");
  });

  it("refuses a round-tripped ref inside the synthetic namespace and a declared empty bundle with refs", () => {
    expect(
      check([...plan.header, { name: `${plan.prefix}x/y`, oid: A }]).map((e) => e.code),
    ).toContain("synthetic_mismatch");
    expect(check(plan.header, { ...git, state: "empty" }).map((e) => e.code)).toContain("state");
  });

  it("refuses a default branch or header ref git would not take, even with nothing held", () => {
    expect(check(plan.header, git, "refs/heads/../main").map((e) => e.code)).toContain("ref_name");
    expect(
      check([...plan.header, { name: "refs/tags/a..b", oid: A }]).map((e) => e.code),
    ).toContain("ref_name");
    const empty = {
      state: "empty" as const,
      head: "unborn" as const,
      refs: 0,
      syntheticPrefix: plan.prefix,
      syntheticRefs: 0,
    };
    expect(
      checkBundleRefs({
        git: empty,
        defaultBranch: "refs/heads/../main",
        header: [],
        mustHave: new Set(),
        historical: new Set(),
        missing: new Set(),
        isValidRefName: valid,
      }).map((e) => e.code),
    ).toEqual(["ref_name"]);
  });

  it("reports at most a fixed number of errors", () => {
    const pulls = Array.from({ length: 500 }, (_, i) => ({ name: `refs/pull/${i}/head`, oid: A }));
    expect(check([...plan.header, ...pulls]).length).toBeLessThanOrEqual(MAX_REPORTED_ERRORS);
  });

  it("refuses a duplicated ref name", () => {
    expect(check([...plan.header, plan.header[1] as BundleRef]).map((e) => e.code)).toContain(
      "duplicate_ref",
    );
  });
});
