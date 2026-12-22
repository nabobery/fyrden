import {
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
import { type Browsed, fail } from "./browse.js";
import {
  type FileWriteDeps,
  type FileWriteInput,
  finishUpload,
  packOf,
  refused,
  storeUpload,
  type WriterOf,
} from "./file-writes.js";

/*
 * Branches and tags created or deleted through the API, as a push of that
 * one ref update with no new objects: the update goes to the upload's R2
 * keys (an empty pack for a creation, none for a deletion), the push path
 * checks it (rulesets, connectivity, the writer's token again on the D1
 * primary) and its commit moves the ref with compare-and-set, recording
 * its audit row and events as a push's.
 */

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

/** Creates or deletes the ref `input` names through the push path. */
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
  const committed = await finishUpload(deps, input, upload.value, {}, (report) =>
    refusedAtCommit(input.ref, report),
  );
  if (!committed.ok) return committed;
  return { ok: true, value: { ref: input.ref, sha: oidToHex(update.new ?? (current as Oid)) } };
}

/** Why `ref` cannot be created or deleted here, or undefined when it can. */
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

/** A refusal at the commit point: the ref created or moved meanwhile, or a rule's. */
function refusedAtCommit(ref: string, report: PushReportSummary): Browsed<never> {
  const reason = report.ok ? "" : report.error;
  if (reason.includes("reference already exists")) return refExists(ref);
  if (reason.includes("reference does not exist")) return refNotFound(ref);
  if (reason.includes("incorrect old value provided"))
    return fail(409, "ref_moved", `${ref} moved while it was being deleted; try again.`);
  if (reason.includes("deletion of the current branch prohibited")) return DEFAULT_BRANCH;
  if (report.refs.some((r) => r.reason === REFNAME_CONFLICT))
    return fail(422, "ref_conflict", `${ref} conflicts with a ref created meanwhile.`);
  return refused(report);
}

const refExists = (ref: string) => fail(422, "ref_exists", `${ref} already exists.`);
const refConflict = (ref: string, existing: string) =>
  fail(422, "ref_conflict", `${ref} cannot be created while ${existing} exists.`);
const refNotFound = (ref: string) => fail(404, "ref_not_found", `No ref ${ref} was found.`);
const DEFAULT_BRANCH = fail(
  422,
  "default_branch",
  "The default branch cannot be deleted; make another branch the default first.",
);
