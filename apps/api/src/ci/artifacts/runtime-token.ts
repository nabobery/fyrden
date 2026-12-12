/*
 * A CI task's runtime token: the JWT the runner gives the job as
 * `ACTIONS_RUNTIME_TOKEN` (from the task context's `gitea_runtime_token`),
 * which the artifact actions send to this forge. HS256 under the CI master
 * key's `runtime` key (HKDF, `fyrden-ci-runtime:v1`), the master key's id as
 * `kid`, so a token signed before a rotation verifies while its key stays
 * active. The artifact client reads only `scp`, unverified, splitting
 * it on spaces and then on `:` (measured), so a run id never holds either.
 */
import { fromBase64Url, toBase64Url } from "../../crypto/bytes.js";
import type { KeyringKey } from "../../crypto/keyring.js";
import type { CiSigningKey, CiSigningKeys } from "../envelope.js";

/** A token's length at its claims' maxima stays within this; the log mask reserve counts on it. */
export const MAX_RUNTIME_TOKEN_BYTES = 512;

/** The rotation overlap must cover this lifetime and every upload URL it authorizes. */
export const MAX_RUNTIME_TTL_S = 24 * 60 * 60;

/** What a runtime token says; `iat` and `exp` in seconds, and `nbf` is `iat`. */
export interface RuntimeTokenClaims {
  /** The run's id (a ULID): never `:` or whitespace, which would break the scope. */
  readonly run: string;
  readonly attempt: number;
  /** The task's number within its run. */
  readonly task: number;
  /** The job's integer id, the `<job id>` of the scope (`JobID`, which the runner logs). */
  readonly jobId: number;
  readonly iat: number;
  readonly exp: number;
}

export type RuntimeTokenCheck =
  | { readonly ok: true; readonly claims: RuntimeTokenClaims }
  | {
      readonly ok: false;
      readonly reason:
        | "malformed"
        | "alg"
        | "kid"
        | "signature"
        | "claims"
        | "not_yet_valid"
        | "expired";
    };

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const RUN_ID = /^[^\s:]+$/;

const scopeOf = (run: string, jobId: number) => `Actions.Results:${run}:${jobId}`;

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const isTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function segment(value: unknown): string {
  return toBase64Url(encoder.encode(JSON.stringify(value)));
}

function objectOf(text: string): Record<string, unknown> | undefined {
  const bytes = fromBase64Url(text);
  if (!bytes) return undefined;
  try {
    const value: unknown = JSON.parse(decoder.decode(bytes));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function claimsOf(payload: Record<string, unknown>): RuntimeTokenClaims | undefined {
  const { iat, nbf, exp, scp, run, attempt, task, JobID } = payload;
  if (!isTime(iat) || !isTime(exp) || nbf !== iat || exp <= iat) return undefined;
  if (typeof run !== "string" || !RUN_ID.test(run)) return undefined;
  if (!isCount(attempt) || !isCount(task) || !isCount(JobID)) return undefined;
  if (scp !== scopeOf(run, JobID)) return undefined;
  return { run, attempt, task, jobId: JobID, iat, exp };
}

/** Signs `claims` under `key`: the same claims and key always give the same token. */
export async function runtimeToken(
  claims: RuntimeTokenClaims,
  key: KeyringKey<CiSigningKey>,
): Promise<string> {
  const payload = {
    iat: claims.iat,
    nbf: claims.iat,
    exp: claims.exp,
    scp: scopeOf(claims.run, claims.jobId),
    run: claims.run,
    attempt: claims.attempt,
    task: claims.task,
    JobID: claims.jobId,
  };
  if (!claimsOf(payload)) throw new Error("runtime token claims are not well formed");
  const input = `${segment({ alg: "HS256", typ: "JWT", kid: key.id })}.${segment(payload)}`;
  const signature = await crypto.subtle.sign("HMAC", key.key.runtime, encoder.encode(input));
  return `${input}.${toBase64Url(new Uint8Array(signature))}`;
}

/**
 * Whether `token` is a runtime token signed under a key in `keys` and valid at `now`
 * (milliseconds): from `nbf`, inclusive, until `exp`, exclusive.
 */
export async function verifyRuntimeToken(
  token: string,
  keys: CiSigningKeys,
  now: number,
): Promise<RuntimeTokenCheck> {
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed" };
  const [headerText = "", payloadText = "", signatureText = ""] = parts;
  const header = objectOf(headerText);
  const payload = objectOf(payloadText);
  const signature = fromBase64Url(signatureText);
  if (!header || !payload || !signature) return { ok: false, reason: "malformed" };
  if (header.alg !== "HS256") return { ok: false, reason: "alg" };
  const key = typeof header.kid === "string" ? keys.byId.get(header.kid) : undefined;
  if (!key) return { ok: false, reason: "kid" };
  const signed = await crypto.subtle.verify(
    "HMAC",
    key.key.runtime,
    signature,
    encoder.encode(`${headerText}.${payloadText}`),
  );
  if (!signed) return { ok: false, reason: "signature" };
  const claims = claimsOf(payload);
  if (!claims || claims.exp - claims.iat > MAX_RUNTIME_TTL_S)
    return { ok: false, reason: "claims" };
  if (now < claims.iat * 1000) return { ok: false, reason: "not_yet_valid" };
  if (now >= claims.exp * 1000) return { ok: false, reason: "expired" };
  return { ok: true, claims };
}
