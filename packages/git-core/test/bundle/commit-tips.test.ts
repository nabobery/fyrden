import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type CommitTipFinding,
  checkCommitTips,
  MAX_COMMIT_TIP_FINDINGS,
} from "../../src/bundle/commit-tips.js";
import { OBJECT_TYPES, type ObjectType } from "../../src/object/object.js";
import { type Oid, oidFromHex, oidToHex } from "../../src/object/oid.js";
import { OID_A, OID_B, OID_C } from "./helpers.js";

const COMMIT = oidFromHex(OID_A);
const TAG = oidFromHex(OID_B);
const TREE = oidFromHex(OID_C);
const BLOB = oidFromHex("3333333333333333333333333333333333333333");
const ABSENT = oidFromHex("4444444444444444444444444444444444444444");

const TYPES = new Map<string, ObjectType>([
  [OID_A, "commit"],
  [OID_B, "tag"],
  [OID_C, "tree"],
  [oidToHex(BLOB), "blob"],
]);
const typeOf = (oid: Oid) => TYPES.get(oidToHex(oid));

const shown = (findings: readonly CommitTipFinding[]) =>
  findings.map((f) =>
    f.code === "missing" ? `missing ${oidToHex(f.oid)}` : `${f.type} ${oidToHex(f.oid)}`,
  );

describe("checkCommitTips", () => {
  it("passes commits", async () => {
    expect(await checkCommitTips([COMMIT, COMMIT], typeOf)).toEqual([]);
    expect(await checkCommitTips([], typeOf)).toEqual([]);
  });

  it("refuses a tag, a tree or a blob, naming its type, without peeling a tag", async () => {
    const findings = await checkCommitTips([TAG, COMMIT, TREE, BLOB], typeOf);
    expect(findings).toEqual([
      { code: "not-commit", oid: TAG, type: "tag" },
      { code: "not-commit", oid: TREE, type: "tree" },
      { code: "not-commit", oid: BLOB, type: "blob" },
    ]);
  });

  it("reports an object the lookup does not find as missing", async () => {
    expect(await checkCommitTips([COMMIT, ABSENT], typeOf)).toEqual([
      { code: "missing", oid: ABSENT },
    ]);
  });

  it("takes an asynchronous lookup", async () => {
    expect(await checkCommitTips([BLOB, ABSENT], async (oid) => typeOf(oid))).toEqual([
      { code: "not-commit", oid: BLOB, type: "blob" },
      { code: "missing", oid: ABSENT },
    ]);
  });

  it("stops looking up once it holds its most findings", async () => {
    const looked: Oid[] = [];
    const tips = Array.from({ length: MAX_COMMIT_TIP_FINDINGS + 5 }, () => ABSENT);
    const findings = await checkCommitTips(tips, (oid) => {
      looked.push(oid);
      return typeOf(oid);
    });
    expect(findings).toHaveLength(MAX_COMMIT_TIP_FINDINGS);
    expect(looked).toHaveLength(MAX_COMMIT_TIP_FINDINGS);
  });

  it("stops before advancing its tips again once it holds its most findings", async () => {
    function* tips() {
      for (let i = 0; i < MAX_COMMIT_TIP_FINDINGS; i++) yield ABSENT;
      throw new Error("advanced past the cap");
    }
    const findings = await checkCommitTips(tips(), typeOf);
    expect(findings).toHaveLength(MAX_COMMIT_TIP_FINDINGS);
  });

  it("reports, in input order and up to its cap, every tip that is not a commit", async () => {
    const oid = fc
      .uint8Array({ minLength: 20, maxLength: 20 })
      .map((b) => oidFromHex(Buffer.from(b).toString("hex")));
    const pool = fc.uniqueArray(
      fc.record({ oid, type: fc.option(fc.constantFrom(...OBJECT_TYPES), { nil: undefined }) }),
      { minLength: 1, maxLength: 8, selector: (o) => oidToHex(o.oid) },
    );
    await fc.assert(
      fc.asyncProperty(
        pool.chain((objects) =>
          fc.tuple(
            fc.constant(objects),
            fc.array(fc.nat(objects.length - 1), { maxLength: 3 * MAX_COMMIT_TIP_FINDINGS }),
            fc.boolean(),
          ),
        ),
        async ([objects, picks, async]) => {
          const types = new Map(objects.map((o) => [oidToHex(o.oid), o.type]));
          const tips = picks.map((i) => objects[i]?.oid as Oid);
          let lookups = 0;
          const lookup = (tip: Oid) => {
            lookups++;
            const type = types.get(oidToHex(tip));
            return async ? Promise.resolve(type) : type;
          };
          const expected: string[] = [];
          let examined = 0;
          for (const tip of tips) {
            if (expected.length === MAX_COMMIT_TIP_FINDINGS) break;
            examined++;
            const type = types.get(oidToHex(tip));
            if (type === undefined) expected.push(`missing ${oidToHex(tip)}`);
            else if (type !== "commit") expected.push(`${type} ${oidToHex(tip)}`);
          }
          expect(shown(await checkCommitTips(tips, lookup))).toEqual(expected);
          expect(lookups).toBe(examined);
        },
      ),
      { numRuns: 200 },
    );
  });
});
