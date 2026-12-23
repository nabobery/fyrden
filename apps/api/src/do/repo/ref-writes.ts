import {
  ATOMIC_TRANSACTION_FAILED,
  DEFAULT_PUSH_POLICY,
  isValidRefname,
  type Oid,
  oidFromHex,
  oidToHex,
  REFNAME_CONFLICT,
  refnameConflicts,
  sortedRefNamespace,
} from "@fyrden/git-core";
import type { PushReportSummary } from "../../git/chunked/head.js";
import { ACCESS_LOST, TOKEN_REVOKED } from "../../git/push/reauthorize.js";
import { CHECKS_CHANGED, RULESETS_CHANGED } from "../../git/push/repo-push.js";
import { type Browsed, fail } from "./browse.js";
import { REPO_EXPORTING } from "./export-holds.js";
import {
  type FileWriteDeps,
  type FileWriteInput,
  finishUpload,
  packOf,
  storeUpload,
  type WriterOf,
} from "./file-writes.js";

const MAX_REF_NAME_BYTES = DEFAULT_PUSH_POLICY.maxRefNameBytes;
const WRITABLE_PREFIXES = ["refs/heads/", "refs/tags/"] as const;

const encoder = new TextEncoder();

export interface RefWriteInput extends WriterOf<FileWriteInput> {
  /** The full ref name, `refs/heads/...` or `refs/tags/...`. */
  readonly ref: string;
  /** The commit a created ref points to; null deletes the ref. */
  readonly sha: string | null;
}

export interface RefWriteResult {
  readonly ref: string;
  /** The commit the ref points to now (created) or pointed to (deleted). */
  readonly sha: string;
}

/**
 * Creates or deletes a branch or tag as a push of that one update with no
 * new objects: its rulesets, compare-and-set, the writer's token checked
 * again on the D1 primary, and a push's audit row and events.
 */
export async function writeRef(
  deps: FileWriteDeps,
  input: RefWriteInput,
): Promise<Browsed<RefWriteResult>> {
  const invalid = invalidRefName(input.ref);
  if (invalid) return fail(422, "invalid_ref", invalid);
  const snapshot = deps.git.refStore.readRefsSync();
  const current = snapshot.refs.get(input.ref);
  let update: { readonly old: Oid | undefined; readonly new: Oid | null };
  if (input.sha === null) {
    if (!current) return refNotFound(input.ref);
    if (snapshot.head === input.ref) return DEFAULT_BRANCH;
    update = { old: current, new: null };
  } else {
    if (current) return refExists(input.ref);
    const [conflict] = refnameConflicts(
      [{ name: input.ref, oldOid: null, newOid: oidFromHex(input.sha) }],
      sortedRefNamespace(snapshot.refs.keys()),
    );
    if (conflict) return refConflict(input.ref, conflict.conflictsWith);
    const target = oidFromHex(input.sha);
    const [row] = deps.git.commitGraph.readSync([target], "verified");
    if (row?.state !== "verified")
      return fail(422, "commit_not_found", `The repository has no commit ${input.sha}.`);
    update = { old: undefined, new: target };
  }
  const refusedByRules = await deps.precheck?.(
    input.principal,
    [
      {
        ref: input.ref,
        old: update.old ? oidToHex(update.old) : null,
        new: update.new ? oidToHex(update.new) : null,
      },
    ],
    input.grantId ?? null,
  );
  if (refusedByRules) return fail(409, "ruleset_violation", refusedByRules);
  const pack = update.new ? await packOf(deps.git, []) : new Uint8Array(0);
  const upload = await storeUpload(deps, input, {
    ref: input.ref,
    head: update.old,
    commit: update.new,
    pack,
  });
  if (!upload.ok) return upload;
  return finishUpload(
    deps,
    input,
    upload.value,
    // The default branch can change after the push is planned: its deletion is refused in the commit.
    {
      fence: () =>
        update.new === null && deps.git.refStore.head() === input.ref
          ? DEFAULT_BRANCH_FENCE
          : undefined,
    },
    (report) => refusedAtCommit(deps, input.ref, update.new === null, report),
  ).then((committed) =>
    committed.ok
      ? { ok: true, value: { ref: input.ref, sha: oidToHex(update.new ?? (current as Oid)) } }
      : committed,
  );
}

export function invalidRefName(ref: string): string | undefined {
  const prefix = WRITABLE_PREFIXES.find((p) => ref.startsWith(p));
  if (!prefix) return "A ref name starts with refs/heads/ or refs/tags/.";
  const bytes = encoder.encode(ref);
  if (!ref.isWellFormed() || bytes.length > MAX_REF_NAME_BYTES)
    return `A ref name is valid UTF-8 of at most ${MAX_REF_NAME_BYTES} bytes.`;
  if (!isValidRefname(bytes.subarray("refs/".length)))
    return `${ref} is not a valid ref name (git check-ref-format).`;
  return undefined;
}

function refusedAtCommit(
  deps: FileWriteDeps,
  ref: string,
  deleting: boolean,
  report: PushReportSummary,
): Browsed<never> {
  const reason = report.ok ? undefined : report.refs.find((r) => r.ref === ref)?.reason;
  switch (reason) {
    case "reference already exists":
      return refExists(ref);
    case "reference does not exist":
    case "incorrect old value provided":
      return deps.git.refStore.readRefsSync().refs.has(ref)
        ? fail(409, "ref_moved", `${ref} moved while it was being deleted; try again.`)
        : refNotFound(ref);
    case "deletion of the current branch prohibited":
    case DEFAULT_BRANCH_FENCE:
      return DEFAULT_BRANCH;
    case REFNAME_CONFLICT:
    case ATOMIC_TRANSACTION_FAILED:
      return fail(422, "ref_conflict", `${ref} conflicts with a ref created meanwhile.`);
    // HEAD is in the rules' stamp: a deletion target made the default after the rules were checked.
    case RULESETS_CHANGED:
    case CHECKS_CHANGED:
      return deleting && deps.git.refStore.head() === ref
        ? DEFAULT_BRANCH
        : fail(409, "rules_changed", `${reason}.`);
    case TOKEN_REVOKED:
      return fail(403, "token_revoked", "The token was revoked before the ref was written.");
    case ACCESS_LOST:
      return fail(404, "repo_not_found", "You no longer have write access to this repository.");
    case REPO_EXPORTING:
      return fail(409, "repo_exporting", REPO_EXPORTING);
    default:
      return fail(
        422,
        "write_refused",
        reason ?? ((report.ok ? "" : report.error) || "The write was refused."),
      );
  }
}

const refExists = (ref: string) => fail(422, "ref_exists", `${ref} already exists.`);
const refConflict = (ref: string, existing: string) =>
  fail(422, "ref_conflict", `${ref} cannot be created while ${existing} exists.`);
const refNotFound = (ref: string) => fail(404, "ref_not_found", `No ref ${ref} was found.`);
const DEFAULT_BRANCH_FENCE = "the ref became the default branch";
const DEFAULT_BRANCH = fail(
  422,
  "default_branch",
  "The default branch cannot be deleted; make another branch the default first.",
);
