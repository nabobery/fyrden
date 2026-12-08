import { isUlid } from "@fyrden/adapters-cloudflare/git";
import { isFullSha, MAX_RETENTION_DAYS, MIN_RETENTION_DAYS, principalTypeOf } from "@fyrden/domain";
import { MAX_WORKFLOW_BYTES } from "@fyrden/domain/ci";

/*
 * What a trigger gives a run: the commit and ref it ran for, the event, who
 * triggered it, the workflow file it read at the workflow commit, and the
 * contexts its expressions read. The trigger chooses the run id and keeps
 * it with its event, so its own retries reach the same run.
 */

export interface RunSpec {
  /** A ULID the trigger persisted with its event. */
  readonly runId: string;
  readonly repoId: string;
  readonly sha: string;
  readonly ref: string;
  readonly event: string;
  /** The principal that triggered the run: the job token's principal, on every attempt. */
  readonly actor: string;
  /**
   * Who started the first attempt, when not `actor`: the agent acting for
   * it under a grant, whose monthly CI minutes its jobs count against too.
   * Absent: `actor` (and on a spec built before the field existed).
   */
  readonly triggeringActor?: string;
  readonly workflow: { readonly path: string; readonly source: string };
  /** Whether the run's code is trusted: untrusted for a pull request's head in another repository. */
  readonly trust: "trusted" | "untrusted";
  /**
   * Whether the run is a fork job: a pull request event whose head is in
   * another repository, whatever the trust (a `pull_request_target` from a
   * fork is trusted code, and still a fork job).
   */
  readonly fork: boolean;
  /**
   * Present when the run waits for a maintainer's approval before any of
   * its attempts is admitted: what the approval binds beyond the spec's
   * own fields (the workflow file's blob and the event's action).
   */
  readonly approval?: { readonly workflowBlob: string; readonly action: string };
  /** The `github` context, as plain JSON data. */
  readonly github?: unknown;
  readonly inputs?: unknown;
  /** The variables snapshot taken when the trigger built the spec; `{}` for an untrusted run. */
  readonly vars?: unknown;
  /**
   * Set when the variables were left out because the contexts' JSON would
   * pass `MAX_RUN_CONTEXTS_BYTES` with them: the run fails at creation.
   */
  readonly varsError?: VarsError;
  /**
   * The days the run is kept after its latest attempt completed, as its
   * repository, organization and deployment set them when the trigger built
   * the spec (the deployment's value caps it again whenever it changes).
   * Absent on a spec built before runs kept one: the deployment's value applies.
   */
  readonly retentionDays?: number;
}

export type VarsError = "variables_too_large";

/** The contexts' stored size, as JSON text. Proposed. */
export const MAX_RUN_CONTEXTS_BYTES = 1024 * 1024;
const MAX_PATH_LENGTH = 1024;
const MAX_REF_LENGTH = 1024;
const MAX_EVENT_LENGTH = 64;

const utf8 = new TextEncoder();

const contextsJson = (github: unknown, inputs: unknown, vars: unknown) =>
  JSON.stringify({ github: github ?? null, inputs: inputs ?? null, vars: vars ?? null });

/**
 * The variables a spec carries: `vars` while the contexts' JSON with them
 * (escaping included: a NUL takes six bytes) fits `MAX_RUN_CONTEXTS_BYTES`,
 * otherwise none, named. `github` is the run's own (its id and number).
 */
export function snapshotVariables(
  vars: Readonly<Record<string, string>>,
  github: unknown,
  inputs: unknown,
): { readonly vars: Record<string, string>; readonly varsError?: VarsError } {
  if (
    Object.keys(vars).length === 0 ||
    utf8.encode(contextsJson(github, inputs, vars)).length <= MAX_RUN_CONTEXTS_BYTES
  )
    return { vars: { ...vars } };
  return { vars: {}, varsError: "variables_too_large" };
}

/** A principal id: one of the known type prefixes and a body (`usr_…`, `agt_…`). */
export function isPrincipalId(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 64) return false;
  return principalTypeOf(value) !== undefined && value.indexOf("_") < value.length - 1;
}

/** The contexts as stored, or a thrown error: a malformed spec is a bug in its caller. */
export function validateRunSpec(spec: RunSpec): string {
  const fail = (what: string): never => {
    throw new TypeError(`invalid run spec: ${what}`);
  };
  if (typeof spec.runId !== "string" || !isUlid(spec.runId)) fail("runId must be a ULID");
  if (typeof spec.repoId !== "string" || spec.repoId.length === 0 || spec.repoId.length > 64)
    fail("repoId");
  if (!isFullSha(spec.sha)) fail("sha must be 40 hex characters");
  if (typeof spec.ref !== "string" || spec.ref.length === 0 || spec.ref.length > MAX_REF_LENGTH)
    fail("ref");
  if (
    typeof spec.event !== "string" ||
    spec.event.length === 0 ||
    spec.event.length > MAX_EVENT_LENGTH
  )
    fail("event");
  // Told when its attempt fails, so it must be a principal (the check outbox passes it on).
  if (!isPrincipalId(spec.actor)) fail("actor must be a principal id");
  if (spec.triggeringActor !== undefined && !isPrincipalId(spec.triggeringActor))
    fail("triggeringActor must be a principal id");
  if (spec.trust !== "trusted" && spec.trust !== "untrusted") fail("trust");
  if (typeof spec.fork !== "boolean") fail("fork");
  if (spec.approval !== undefined) {
    const { workflowBlob, action } = spec.approval ?? {};
    if (typeof workflowBlob !== "string" || !/^[0-9a-f]{40}$/.test(workflowBlob))
      fail("approval.workflowBlob");
    if (typeof action !== "string" || action.length === 0 || action.length > MAX_EVENT_LENGTH)
      fail("approval.action");
  }
  const { path, source } = spec.workflow ?? {};
  if (typeof path !== "string" || path.length === 0 || path.length > MAX_PATH_LENGTH) fail("path");
  if (typeof source !== "string" || utf8.encode(source).length > MAX_WORKFLOW_BYTES)
    fail(`workflow source must be a string of at most ${MAX_WORKFLOW_BYTES} bytes`);
  if (spec.varsError !== undefined && spec.varsError !== "variables_too_large") fail("varsError");
  if (
    spec.retentionDays !== undefined &&
    !(
      Number.isSafeInteger(spec.retentionDays) &&
      spec.retentionDays >= MIN_RETENTION_DAYS &&
      spec.retentionDays <= MAX_RETENTION_DAYS
    )
  )
    fail("retentionDays");
  const contexts = contextsJson(spec.github, spec.inputs, spec.vars);
  if (utf8.encode(contexts).length > MAX_RUN_CONTEXTS_BYTES)
    fail(`contexts exceed ${MAX_RUN_CONTEXTS_BYTES} bytes`);
  return contexts;
}

/**
 * A digest of the spec, so a repeated create is told from a different one.
 * `triggeringActor` is left out: the event fixes it with the run id, and a
 * create retried across a code update that drops or adds the field is the same run.
 */
export async function specDigest(spec: RunSpec, contexts: string): Promise<string> {
  const canonical = JSON.stringify([
    spec.runId,
    spec.repoId,
    spec.sha,
    spec.ref,
    spec.event,
    spec.actor,
    spec.workflow.path,
    spec.workflow.source,
    contexts,
    spec.trust,
    spec.fork,
    spec.approval ?? null,
    // Only when set, so a spec without one keeps the digest it had before the field existed.
    ...(spec.varsError ? [spec.varsError] : []),
    // Tagged, so that it is told apart from a variables error in the same place.
    ...(spec.retentionDays === undefined ? [] : [{ retentionDays: spec.retentionDays }]),
  ]);
  const hash = await crypto.subtle.digest("SHA-256", utf8.encode(canonical));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
