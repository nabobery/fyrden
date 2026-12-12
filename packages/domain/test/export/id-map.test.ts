import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  externalAuthorId,
  externalAuthorSource,
  firstFreeNumbered,
  freeExternalAuthorId,
  IdMap,
  isExternalAuthorId,
  LOCAL_KINDS,
  MAX_EXTERNAL_AUTHOR_SUFFIX,
  missingMappings,
  orderViolations,
  parseSourceKey,
  type SourceRef,
  type SourceScope,
  sourceKey,
} from "../../src/export/id-map.js";
import { ID_PREFIXES, isId } from "../../src/ids.js";
import { principalTypeOf } from "../../src/principals/principal.js";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ulidBody = fc.string({ unit: fc.constantFrom(...CROCKFORD), minLength: 26, maxLength: 26 });
const principalId = fc
  .tuple(fc.constantFrom("usr", "org", "agt", "ins"), ulidBody)
  .map(([p, b]) => `${p}_${b}`);
const githubId = fc.bigInt({ min: 1n, max: 10n ** 20n - 1n }).map(String);
const repoId = ulidBody.map((b) => `rep_${b}`);
const usr = (c: string) => `usr_${c.repeat(26)}`;
const sourceScope = fc.oneof(
  repoId.map((repo): SourceScope => ({ system: "fyrden", repo })),
  githubId.map((repo): SourceScope => ({ system: "github", repo })),
);
const sourceRef = fc.oneof(
  principalId.map((id): SourceRef => ({ kind: "principal", system: "fyrden", id })),
  principalId.map(
    (id): SourceRef => ({
      kind: "principal",
      system: "fyrden",
      id: externalAuthorId({ system: "fyrden", id }),
    }),
  ),
  githubId.map((id): SourceRef => ({ kind: "principal", system: "github", id })),
  sourceScope.map((scope): SourceRef => ({ kind: "repo", scope })),
  fc
    .tuple(
      fc.constantFrom(...LOCAL_KINDS),
      sourceScope,
      fc.integer({ min: 1, max: 2 ** 40 }),
      githubId,
    )
    .map(
      ([kind, scope, fyrdenLocal, githubLocal]): SourceRef => ({
        kind,
        scope,
        local: scope.system === "fyrden" ? fyrdenLocal : githubLocal,
      }),
    ),
);

describe("external-author ids", () => {
  it("are never a principal's id, whatever the source", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          principalId.map((id) => externalAuthorId({ system: "fyrden", id })),
          githubId.map((id) => externalAuthorId({ system: "github", id })),
        ),
        (id) => {
          expect(isId(id)).toBe(false);
          expect(principalTypeOf(id)).toBeUndefined();
          expect(isExternalAuthorId(id)).toBe(true);
          expect(id.length).toBeLessThanOrEqual(64);
        },
      ),
    );
  });

  it("keeps `ext` out of the id prefixes, so no factory can mint one", () => {
    expect(ID_PREFIXES as readonly string[]).not.toContain("ext");
  });

  it("is the same id for the same author", () => {
    expect(externalAuthorId({ system: "github", id: "583231" })).toBe("ext_github_583231");
    expect(externalAuthorId({ system: "fyrden", id: `usr_${"0".repeat(26)}` })).toBe(
      `ext_fyrden_usr_${"0".repeat(26)}`,
    );
  });

  it("refuses non-canonical GitHub ids and non-principal Fyrden ids", () => {
    for (const id of ["0", "012", "1e3", "-1", " 1", "1.0", "123456789012345678901", ""])
      expect(() => externalAuthorId({ system: "github", id })).toThrow(RangeError);
    for (const id of [`tok_${"0".repeat(26)}`, `rep_${"0".repeat(26)}`, "usr_short"])
      expect(() => externalAuthorId({ system: "fyrden", id })).toThrow(RangeError);
  });

  it("does not take a principal id or a malformed external id as external", () => {
    expect(isExternalAuthorId(`usr_${"0".repeat(26)}`)).toBe(false);
    expect(isExternalAuthorId("ext_github_01")).toBe(false);
    expect(isExternalAuthorId("ext_gitlab_1")).toBe(false);
    expect(isExternalAuthorId(`ext_fyrden_tok_${"0".repeat(26)}`)).toBe(false);
  });
});

describe("externalAuthorSource", () => {
  it("names the author an external id, usual or numbered, was made from", () => {
    const usr = `usr_${"0".repeat(26)}`;
    expect(externalAuthorSource("ext_github_583231")).toEqual({ system: "github", id: "583231" });
    expect(externalAuthorSource("ext_github_583231_2")).toEqual({ system: "github", id: "583231" });
    expect(externalAuthorSource(`ext_fyrden_${usr}`)).toEqual({ system: "fyrden", id: usr });
    expect(externalAuthorSource(`ext_fyrden_${usr}_7`)).toEqual({ system: "fyrden", id: usr });
  });

  it("is null for anything not an external author id", () => {
    for (const id of [`usr_${"0".repeat(26)}`, "ext_github_01", "ext_gitlab_1", "ext_github_1_0"])
      expect(externalAuthorSource(id)).toBeNull();
  });

  it("gives back the source every free id was made from", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: 10n ** 19n }), fc.nat(5), (n, k) => {
        const source = { system: "github" as const, id: n.toString() };
        const taken = new Set(
          Array.from({ length: k }, (_, i) =>
            i === 0 ? externalAuthorId(source) : `${externalAuthorId(source)}_${i}`,
          ),
        );
        expect(externalAuthorSource(freeExternalAuthorId(source, taken))).toEqual(source);
      }),
    );
  });
});

describe("freeExternalAuthorId", () => {
  it("takes the usual id when free, and the first numbered one otherwise", () => {
    const id = usr("C");
    const usual = externalAuthorId({ system: "fyrden", id });
    expect(freeExternalAuthorId({ system: "fyrden", id }, new Set())).toBe(usual);
    expect(freeExternalAuthorId({ system: "fyrden", id }, new Set([usual]))).toBe(`${usual}_1`);
    expect(
      freeExternalAuthorId(
        { system: "github", id: "9" },
        new Set(["ext_github_9", "ext_github_9_1"]),
      ),
    ).toBe("ext_github_9_2");
  });

  it("is always an external author id, never a principal id, within 64 characters", () => {
    fc.assert(
      fc.property(principalId, fc.integer({ min: 0, max: 50 }), (id, taken) => {
        const usual = externalAuthorId({ system: "fyrden", id });
        const occupied = new Set([
          usual,
          ...Array.from({ length: taken }, (_, k) => `${usual}_${k + 1}`),
        ]);
        const free = freeExternalAuthorId({ system: "fyrden", id }, occupied);
        expect(occupied.has(free)).toBe(false);
        expect(isExternalAuthorId(free)).toBe(true);
        expect(isId(free)).toBe(false);
        expect(free.length).toBeLessThanOrEqual(64);
      }),
    );
  });

  it("numbers up to the last suffix it may use, then refuses", () => {
    expect(firstFreeNumbered("u", new Set(["u", "u_1", "u_2"]), 3)).toBe("u_3");
    expect(() => firstFreeNumbered("u", new Set(["u", "u_1", "u_2", "u_3"]), 3)).toThrow(
      RangeError,
    );
  });

  it("stops at the largest suffix an external author id accepts", () => {
    const usual = externalAuthorId({ system: "github", id: "9" });
    expect(isExternalAuthorId(`${usual}_${MAX_EXTERNAL_AUTHOR_SUFFIX}`)).toBe(true);
    expect(isExternalAuthorId(`${usual}_${MAX_EXTERNAL_AUTHOR_SUFFIX + 1}`)).toBe(false);
  });

  it("refuses non-canonical numbered forms", () => {
    expect(isExternalAuthorId("ext_github_9_0")).toBe(false);
    expect(isExternalAuthorId("ext_github_9_01")).toBe(false);
    expect(isExternalAuthorId("ext_github_9_")).toBe(false);
  });
});

describe("source keys", () => {
  it("are distinct for distinct references and stable for equal ones", () => {
    fc.assert(
      fc.property(sourceRef, sourceRef, (a, b) => {
        expect(sourceKey(a) === sourceKey(b)).toBe(JSON.stringify(a) === JSON.stringify(b));
      }),
    );
  });

  it("keeps a Fyrden principal and an external author derived from it as two actors", () => {
    const id = usr("C");
    expect(
      sourceKey({
        kind: "principal",
        system: "fyrden",
        id: externalAuthorId({ system: "fyrden", id }),
      }),
    ).not.toBe(sourceKey({ kind: "principal", system: "fyrden", id }));
  });

  it("scopes repository-local ids by their repository", () => {
    const a = sourceKey({
      kind: "label",
      scope: { system: "fyrden", repo: `rep_${"A".repeat(26)}` },
      local: 3,
    });
    const b = sourceKey({
      kind: "label",
      scope: { system: "fyrden", repo: `rep_${"B".repeat(26)}` },
      local: 3,
    });
    expect(a).not.toBe(b);
  });

  it("names a GitHub repository by its canonical decimal id", () => {
    expect(() =>
      sourceKey({ kind: "label", scope: { system: "github", repo: "007" }, local: "1" }),
    ).toThrow(RangeError);
    expect(sourceKey({ kind: "label", scope: { system: "github", repo: "7" }, local: "1" })).toBe(
      "label|github:7|1",
    );
  });

  it("parse back to the reference they were made from", () => {
    fc.assert(
      fc.property(sourceRef, (ref) => {
        expect(parseSourceKey(sourceKey(ref))).toEqual(ref);
      }),
    );
  });

  it("parse only in canonical form", () => {
    const decimal = fc.integer({ min: 1, max: 2 ** 40 }).map(String);
    const zeros = fc.integer({ min: 1, max: 3 }).map((n) => "0".repeat(n));
    fc.assert(
      fc.property(repoId, githubId, decimal, zeros, (repo, github, local, pad) => {
        for (const key of [
          `label|fyrden:${repo}|${pad}${local}`,
          `label|github:${github}|${pad}${local}`,
          `label|github:${pad}${github}|${local}`,
          `principal|github|${pad}${github}`,
          `repo|fyrden:${repo}|${local}`,
          `label|fyrden:${repo}|${local}.0`,
        ])
          expect(parseSourceKey(key)).toBeUndefined();
      }),
    );
  });
});

const REPO = { system: "fyrden", repo: `rep_${"A".repeat(26)}` } as const;
const label = (local: number): SourceRef => ({ kind: "label", scope: REPO, local });
const review = (local: number): SourceRef => ({ kind: "review", scope: REPO, local });
describe("IdMap", () => {
  it("never maps two source repositories, or two principals, to one destination", () => {
    const map = new IdMap();
    const dest = `rep_${"Z".repeat(26)}`;
    expect(map.bind({ kind: "repo", scope: REPO }, dest)).toEqual({ ok: true });
    expect(map.bind({ kind: "repo", scope: { system: "github", repo: "99" } }, dest)).toEqual({
      ok: false,
      code: "not_injective",
    });
    expect(map.bind({ kind: "principal", system: "fyrden", id: usr("A") }, usr("D"))).toEqual({
      ok: true,
    });
    expect(map.bind({ kind: "principal", system: "github", id: "5" }, usr("D"))).toEqual({
      ok: false,
      code: "not_injective",
    });
  });

  it("binds and resolves; binding the same pair again is a no-op", () => {
    const map = new IdMap();
    expect(map.bind(label(1), 7)).toEqual({ ok: true });
    expect(map.bind(label(1), 7)).toEqual({ ok: true });
    const github = { system: "github", repo: "7" } as const;
    expect(map.bind({ kind: "label", scope: github, local: 1 }, 7)).toEqual({
      ok: false,
      code: "invalid_key",
    });
    expect(map.bind({ kind: "label", scope: github, local: "1" }, 7)).toEqual({ ok: true });
    expect(map.get(label(1))).toBe(7);
    expect(map.get(label(2))).toBeUndefined();
  });

  it("refuses rebinding a source to another destination", () => {
    const map = new IdMap();
    map.bind(label(1), 7);
    expect(map.bind(label(1), 8)).toEqual({ ok: false, code: "rebound" });
  });

  it("refuses two sources of one kind and scope on one destination", () => {
    const map = new IdMap();
    map.bind(label(1), 7);
    expect(map.bind(label(2), 7)).toEqual({ ok: false, code: "not_injective" });
    // Another kind may use the same number.
    expect(map.bind(review(2), 7)).toEqual({ ok: true });
  });

  it("refuses destination values of the wrong form", () => {
    const map = new IdMap();
    expect(map.bind(label(1), 0)).toEqual({ ok: false, code: "invalid_destination" });
    expect(map.bind(label(1), "7")).toEqual({ ok: false, code: "invalid_destination" });
    const p: SourceRef = { kind: "principal", system: "fyrden", id: usr("A") };
    expect(map.bind(p, `tok_${"A".repeat(26)}`)).toEqual({
      ok: false,
      code: "invalid_destination",
    });
    expect(map.bind(p, externalAuthorId({ system: "fyrden", id: usr("A") }))).toEqual({
      ok: true,
    });
    const r: SourceRef = { kind: "repo", scope: REPO };
    expect(map.bind(r, usr("B"))).toEqual({ ok: false, code: "invalid_destination" });
    expect(map.bind(r, `rep_${"B".repeat(26)}`)).toEqual({ ok: true });
  });

  it("lets two sources share an external author id only when they are the same author", () => {
    const map = new IdMap();
    const ext = externalAuthorId({ system: "github", id: "42" });
    expect(map.bind({ kind: "principal", system: "github", id: "42" }, ext)).toEqual({ ok: true });
    expect(map.bind({ kind: "principal", system: "github", id: "43" }, ext)).toEqual({
      ok: false,
      code: "not_injective",
    });
  });

  it("round-trips through its entries and re-checks them on load", () => {
    const map = new IdMap();
    map.bind(label(1), 7);
    map.bind(label(2), 9);
    const loaded = IdMap.fromEntries(map.entries());
    expect(loaded.ok && loaded.map.get(label(2))).toBe(9);
    const bad = [...map.entries(), [sourceKey(label(3)), 9] as const];
    expect(IdMap.fromEntries(bad)).toMatchObject({ ok: false, code: "not_injective" });
    expect(IdMap.fromEntries([["nonsense", 1]])).toMatchObject({ ok: false, code: "invalid_key" });
    const rebound = [[sourceKey(label(1)), 7] as const, [sourceKey(label(1)), 8] as const];
    expect(IdMap.fromEntries(rebound)).toMatchObject({ ok: false, code: "rebound" });
    expect(IdMap.fromEntries([[sourceKey(label(1)), "rep_x"]])).toMatchObject({
      ok: false,
      code: "invalid_destination",
    });
  });

  it("reports references with no binding", () => {
    const map = new IdMap();
    map.bind(label(1), 7);
    expect(missingMappings(map, [label(1), label(2), label(2)])).toEqual([sourceKey(label(2))]);
    expect(missingMappings(map, [label(1)])).toEqual([]);
  });

  it("reports pairs whose source and destination order disagree", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 1, max: 1000 }), { minLength: 1, maxLength: 30 }),
        (sources) => {
          const map = new IdMap();
          const sorted = [...sources].sort((a, b) => a - b);
          sorted.forEach((s, i) => {
            map.bind(review(s), 100 + i);
          });
          expect(orderViolations(map, "review", REPO)).toEqual([]);
        },
      ),
    );
    const map = new IdMap();
    map.bind(review(1), 20);
    map.bind(review(2), 10);
    map.bind(label(1), 1);
    expect(orderViolations(map, "review", REPO)).toEqual([
      [sourceKey(review(1)), sourceKey(review(2))],
    ]);
    // GitHub ids past 2^53, which a Number would make equal or misorder.
    const GH = { system: "github", repo: "1" } as const;
    const gh = (local: string): SourceRef => ({ kind: "review", scope: GH, local });
    const big = new IdMap();
    big.bind(gh("9007199254740993"), 1);
    big.bind(gh("9007199254740992"), 2);
    big.bind(gh("10000000000000000000"), 3);
    expect(orderViolations(big, "review", GH)).toEqual([
      [sourceKey(gh("9007199254740992")), sourceKey(gh("9007199254740993"))],
    ]);
  });
});
