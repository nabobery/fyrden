import type { ObjectType } from "../object/object.js";
import type { Oid } from "../object/oid.js";

export type CommitTipFinding =
  | { readonly code: "missing"; readonly oid: Oid }
  | {
      readonly code: "not-commit";
      readonly oid: Oid;
      readonly type: Exclude<ObjectType, "commit">;
    };

/** Findings `checkCommitTips` reports at most; it reads and looks up no tip after the last of them. */
export const MAX_COMMIT_TIP_FINDINGS = 100;

/**
 * The tips that are not commits, in input order: `not-commit` with the
 * type `typeOf` reports (an annotated tag is not peeled), or `missing`
 * when `typeOf` finds no object. It stops reading tips once it holds
 * `MAX_COMMIT_TIP_FINDINGS` findings, so a result that long is not
 * exhaustive. For refs that must name a commit, such as a pull request's
 * current head, once a bundle's pack is indexed.
 */
export async function checkCommitTips(
  tips: Iterable<Oid>,
  typeOf: (oid: Oid) => ObjectType | undefined | Promise<ObjectType | undefined>,
): Promise<CommitTipFinding[]> {
  const findings: CommitTipFinding[] = [];
  for (const oid of tips) {
    const type = await typeOf(oid);
    if (type === undefined) findings.push({ code: "missing", oid });
    else if (type !== "commit") findings.push({ code: "not-commit", oid, type });
    if (findings.length === MAX_COMMIT_TIP_FINDINGS) break;
  }
  return findings;
}
