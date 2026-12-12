import { type Logger, type Metrics, secret } from "@fyrden/adapters-cloudflare/obs";
import type { Context, Hono } from "hono";
import type { AppEnv } from "../../app.js";
import type {
  ArtifactCaller,
  ArtifactCreateAnswer,
  ArtifactDeleteAnswer,
  ArtifactFinalizeAnswer,
  ArtifactListAnswer,
  ArtifactSignAnswer,
} from "../../do/run/artifacts.js";
import { gitRouter } from "../../git/router.js";
import { readPrefix } from "../../runner/connect.js";
import { clock } from "../../services.js";
import { type CiSigningKeys, ciSigningKeys } from "../envelope.js";
import { artifactCallAdmitted } from "./rate-limit.js";
import { type RuntimeTokenClaims, verifyRuntimeToken } from "./runtime-token.js";
import { type ArtifactUrlGrant, DOWNLOAD_URL_TTL_S, signArtifactUrl } from "./signed-url.js";

/*
 * The artifact service the stock upload-artifact and download-artifact
 * actions call: Twirp over JSON (proto field names, int64 values as strings,
 * unknown fields ignored), each call carrying the task's runtime token as a
 * bearer. Blob URLs it answers are served by blob.ts.
 */

export const ARTIFACT_TWIRP_PREFIX = "/twirp/github.actions.results.api.v1.ArtifactService/";

const MAX_BODY_BYTES = 64 * 1024;
const BEARER = /^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\s*$/i;
const RFC3339_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/;
/** RFC 3339 §5.6 with each field in range (§5.7): `Date.parse` alone rolls 2030-02-30 over to March. */
function isRfc3339Time(text: string): boolean {
  const m = RFC3339_TIME.exec(text);
  if (!m) return false;
  const field = (i: number) => Number(m[i] ?? 0);
  const [year, month, day, hour, minute, second] = [1, 2, 3, 4, 5, 6].map(field) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (days === undefined || day < 1 || day > days) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  return field(8) <= 23 && field(9) <= 59;
}

const INT64_TEXT = /^-?(0|[1-9][0-9]{0,18})$/;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/**
 * A `msg` holding this is the client's usage error, which it does not retry (verified,
 * https://raw.githubusercontent.com/actions/toolkit/main/packages/artifact/src/internal/shared/artifact-twirp-client.ts).
 */
const INSUFFICIENT_USAGE = "insufficient usage";
export const UPLOADS_NOT_ENABLED = "artifact uploads are not enabled on this deployment";

const STATUS = {
  malformed: 400,
  invalid_argument: 400,
  unauthenticated: 401,
  bad_route: 404,
  not_found: 404,
  already_exists: 409,
  failed_precondition: 412,
  resource_exhausted: 429,
  unavailable: 503,
} as const;

type TwirpCode = keyof typeof STATUS;

const twirpError = (code: TwirpCode, msg: string): Response =>
  Response.json({ code, msg }, { status: STATUS[code] });

const twirpAnswer = (body: Record<string, unknown>): Response => Response.json(body);

type Body = Readonly<Record<string, unknown>>;

interface Call {
  readonly c: Context<AppEnv>;
  readonly method: string;
  readonly claims: RuntimeTokenClaims;
  readonly caller: ArtifactCaller;
  readonly keys: CiSigningKeys;
  readonly body: Body;
  readonly now: number;
  readonly log: Logger;
  readonly metrics: Metrics;
}

type Method = (call: Call) => Promise<Response>;

const METHODS: Readonly<Record<string, Method>> = {
  CreateArtifact: createArtifact,
  FinalizeArtifact: finalizeArtifact,
  ListArtifacts: listArtifacts,
  GetSignedArtifactURL: getSignedArtifactUrl,
  DeleteArtifact: deleteArtifact,
};

/**
 * A repository's one-segment git endpoints (`git-upload-pack`, ...). The
 * prefix is also the git path of a repository named after the service under
 * an account named `twirp`, so these names stay git's, as does every path
 * deeper than one segment.
 */
const GIT_ENDPOINTS: ReadonlySet<string> = new Set(
  gitRouter.routes.flatMap(({ path }) => {
    const [, owner, repo, endpoint, ...rest] = path.split("/");
    return owner === ":owner" &&
      repo === ":repo" &&
      endpoint &&
      !endpoint.startsWith(":") &&
      rest.length === 0
      ? [endpoint]
      : [];
  }),
);

export function mountArtifactTwirp(app: Hono<AppEnv>): void {
  app.all(`${ARTIFACT_TWIRP_PREFIX}:method`, (c, next) =>
    GIT_ENDPOINTS.has(c.req.param("method")) ? next() : serve(c),
  );
}

async function serve(c: Context<AppEnv>): Promise<Response> {
  const name = new URL(c.req.url).pathname.slice(ARTIFACT_TWIRP_PREFIX.length);
  const method = Object.hasOwn(METHODS, name) ? METHODS[name] : undefined;
  if (c.req.method !== "POST" || !method)
    return twirpError("bad_route", "The artifact service has no such method.");
  const type = (c.req.header("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json")
    return twirpError("bad_route", "The artifact service takes JSON requests.");
  const log = c.get("log");
  const bearer = BEARER.exec(c.req.header("Authorization") ?? "")?.[1];
  const now = clock();
  const keys = await ciSigningKeys(c.env);
  const verified = bearer
    ? await verifyRuntimeToken(bearer, keys, now)
    : ({ ok: false, reason: "malformed" } as const);
  if (!verified.ok) {
    log.info("an artifact call's runtime token was refused", {
      method: name,
      reason: verified.reason,
      token: secret(bearer),
    });
    return twirpError("unauthenticated", "The runtime token is not valid.");
  }
  const { claims } = verified;
  if (!(await artifactCallAdmitted(c.env, claims.run, claims.task)))
    return twirpError("resource_exhausted", "Too many artifact calls from this task; slow down.");
  const { bytes, truncated } = await readPrefix(c.req.raw, MAX_BODY_BYTES);
  if (truncated) return twirpError("malformed", "The request body is too large.");
  const body = jsonObject(bytes);
  if (!body) return twirpError("malformed", "The request body is not a JSON object.");
  if (body.workflow_run_backend_id !== claims.run) {
    log.info("an artifact call named another run", {
      method: name,
      run: claims.run,
      task: claims.task,
    });
    return twirpError("unauthenticated", "The request's run is not the runtime token's.");
  }
  return method({
    c,
    method: name,
    claims,
    caller: { jobId: claims.jobId, task: claims.task, attempt: claims.attempt },
    keys,
    body,
    now,
    log,
    metrics: c.get("metrics"),
  });
}

function jsonObject(bytes: Uint8Array): Body | undefined {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Body)
      : undefined;
  } catch {
    return undefined;
  }
}

function int64(value: unknown, fallback?: bigint): bigint | undefined {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "number") return Number.isSafeInteger(value) ? BigInt(value) : undefined;
  if (typeof value !== "string" || !INT64_TEXT.test(value)) return undefined;
  const n = BigInt(value);
  return n >= INT64_MIN && n <= INT64_MAX ? n : undefined;
}

const safeNumber = (n: bigint | undefined): number | undefined =>
  n !== undefined && n >= BigInt(Number.MIN_SAFE_INTEGER) && n <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(n)
    : undefined;

const text = (value: unknown): string | undefined =>
  value === undefined || value === null ? "" : typeof value === "string" ? value : undefined;

const optionalText = (value: unknown): string | null | undefined =>
  value === undefined || value === null ? null : typeof value === "string" ? value : undefined;

/** The body's job id is the token's job: Create and Finalize act only for their own job. */
const ownJob = (call: Call): boolean =>
  int64(call.body.workflow_job_run_backend_id) === BigInt(call.claims.jobId);

const run = (call: Call) => call.c.env.RUN.getByName(call.claims.run);

async function rpc<T>(
  call: Call,
  op: string,
  fn: () => PromiseLike<unknown>,
): Promise<T | undefined> {
  call.metrics.count("do.request", { class: "RunDO", method: op });
  try {
    return (await fn()) as T;
  } catch (error) {
    call.log.warn("an artifact call's run object call failed", {
      method: call.method,
      run: call.claims.run,
      task: call.claims.task,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

type RefusalCode = Extract<
  | ArtifactCreateAnswer
  | ArtifactFinalizeAnswer
  | ArtifactListAnswer
  | ArtifactSignAnswer
  | ArtifactDeleteAnswer,
  { ok: false }
>["code"];

function refused(
  call: Call,
  answer: { readonly code: RefusalCode; readonly retryAt?: number },
  artifact?: number,
): Response {
  call.log.info("an artifact call was refused", {
    method: call.method,
    run: call.claims.run,
    task: call.claims.task,
    ...(artifact !== undefined && { artifact }),
    code: answer.code,
  });
  switch (answer.code) {
    case "quota_spent":
      return twirpError(
        "failed_precondition",
        `${INSUFFICIENT_USAGE}: the deployment's artifact allowance for the day is spent${
          answer.retryAt !== undefined ? ` until ${new Date(answer.retryAt).toISOString()}` : ""
        }.`,
      );
    case "storage_full":
      return twirpError(
        "failed_precondition",
        `${INSUFFICIENT_USAGE}: the deployment's artifact storage is full.`,
      );
    case "over_part_cap":
      return twirpError(
        "failed_precondition",
        `${INSUFFICIENT_USAGE}: the artifact has more parts than this deployment's plan allows.`,
      );
    case "not_enabled":
      return twirpError("failed_precondition", UPLOADS_NOT_ENABLED);
    case "too_many":
      return twirpError("failed_precondition", "An attempt holds at most 500 artifacts.");
    case "not_assembled":
      return twirpError("failed_precondition", "The artifact's upload is not complete.");
    case "unavailable":
      return twirpError("unavailable", "The artifact service is busy; try again.");
    case "already_exists":
      return twirpError("already_exists", "An artifact with this name already exists.");
    case "invalid_argument":
      return twirpError("invalid_argument", "The request's fields are not valid.");
    case "hash_mismatch":
      return twirpError(
        "invalid_argument",
        "The uploaded bytes do not match the declared size or hash.",
      );
    case "not_found":
    case "run_not_found":
      return twirpError("not_found", "No such artifact.");
    case "unauthenticated":
      return twirpError("unauthenticated", "The runtime token's task is not running.");
    default: {
      const unmapped: never = answer.code;
      throw new Error(`unmapped artifact refusal ${String(unmapped)}`);
    }
  }
}

const busy = () => twirpError("unavailable", "The artifact service is busy; try again.");

async function blobUrl(call: Call, grant: ArtifactUrlGrant): Promise<string | undefined> {
  const key = call.keys.current;
  if (!key) {
    call.log.warn("an artifact URL was not signed: no active signing key", {
      reason: call.keys.misconfigured ?? "missing CI master key",
      run: call.claims.run,
      task: call.claims.task,
      artifact: grant.id,
    });
    return undefined;
  }
  return `${new URL(call.c.req.url).origin}${await signArtifactUrl(grant, key)}`;
}

async function createArtifact(call: Call): Promise<Response> {
  if (!ownJob(call))
    return twirpError("unauthenticated", "The request's job is not the runtime token's.");
  const { body } = call;
  const name = text(body.name);
  const version = safeNumber(int64(body.version, 0n));
  const mimeType = optionalText(body.mime_type);
  let expiresAt: number | null = null;
  if (body.expires_at !== undefined && body.expires_at !== null) {
    const parsed =
      typeof body.expires_at === "string" && isRfc3339Time(body.expires_at)
        ? Date.parse(body.expires_at)
        : Number.NaN;
    if (!Number.isFinite(parsed))
      return twirpError("invalid_argument", "expires_at: an RFC 3339 time.");
    expiresAt = parsed;
  }
  if (name === undefined || version === undefined || mimeType === undefined)
    return twirpError("invalid_argument", "The request's fields are not valid.");
  const answer = await rpc<ArtifactCreateAnswer>(call, "artifactCreate", () =>
    run(call).artifactCreate(call.caller, { name, version, expiresAt, mimeType }),
  );
  if (!answer) return busy();
  if (!answer.ok) return refused(call, answer);
  const url = await blobUrl(call, {
    run: call.claims.run,
    id: answer.id,
    task: call.claims.task,
    exp: call.claims.exp,
    purpose: "upload",
    uploadId: answer.uploadId,
  });
  if (!url) return busy();
  return twirpAnswer({ ok: true, signed_upload_url: url });
}

async function finalizeArtifact(call: Call): Promise<Response> {
  if (!ownJob(call))
    return twirpError("unauthenticated", "The request's job is not the runtime token's.");
  const name = text(call.body.name);
  const size = safeNumber(int64(call.body.size, 0n));
  const hash = optionalText(call.body.hash);
  if (name === undefined || size === undefined || hash === undefined)
    return twirpError("invalid_argument", "The request's fields are not valid.");
  const answer = await rpc<ArtifactFinalizeAnswer>(call, "artifactFinalize", () =>
    run(call).artifactFinalize(call.caller, { name, size, hash }),
  );
  if (!answer) return busy();
  if (!answer.ok) return refused(call, answer);
  return twirpAnswer({ ok: true, artifact_id: String(answer.id) });
}

async function listArtifacts(call: Call): Promise<Response> {
  const { body } = call;
  if (int64(body.workflow_job_run_backend_id) === undefined)
    return twirpError("invalid_argument", "workflow_job_run_backend_id: an int64.");
  const name = optionalText(body.name_filter);
  const id =
    body.id_filter === undefined || body.id_filter === null
      ? null
      : safeNumber(int64(body.id_filter));
  if (name === undefined || id === undefined)
    return twirpError("invalid_argument", "The request's filters are not valid.");
  const answer = await rpc<ArtifactListAnswer>(call, "artifactList", () =>
    run(call).artifactList(call.caller, { name, id }),
  );
  if (!answer) return busy();
  if (!answer.ok) return refused(call, answer);
  return twirpAnswer({
    artifacts: answer.artifacts.map((artifact) => ({
      workflow_run_backend_id: call.claims.run,
      workflow_job_run_backend_id: String(artifact.jobId),
      database_id: String(artifact.id),
      name: artifact.name,
      size: String(artifact.size),
      created_at: new Date(artifact.createdAt).toISOString(),
      ...(artifact.digest !== null && { digest: artifact.digest }),
    })),
  });
}

function artifactJob(call: Call): number | "invalid" | undefined {
  const job = int64(call.body.workflow_job_run_backend_id);
  if (job === undefined) return "invalid";
  return safeNumber(job);
}

async function getSignedArtifactUrl(call: Call): Promise<Response> {
  const name = text(call.body.name);
  const jobId = artifactJob(call);
  if (name === undefined || jobId === "invalid")
    return twirpError("invalid_argument", "The request's fields are not valid.");
  if (jobId === undefined) return refused(call, { code: "not_found" });
  const answer = await rpc<ArtifactSignAnswer>(call, "artifactSign", () =>
    run(call).artifactSign(call.caller, { name, jobId }),
  );
  if (!answer) return busy();
  if (!answer.ok) return refused(call, answer);
  const url = await blobUrl(call, {
    run: call.claims.run,
    id: answer.id,
    task: call.claims.task,
    exp: Math.floor(call.now / 1000) + DOWNLOAD_URL_TTL_S,
    purpose: "download",
  });
  if (!url) return busy();
  return twirpAnswer({ signed_url: url });
}

async function deleteArtifact(call: Call): Promise<Response> {
  const name = text(call.body.name);
  const jobId = artifactJob(call);
  if (name === undefined || jobId === "invalid")
    return twirpError("invalid_argument", "The request's fields are not valid.");
  if (jobId === undefined) return refused(call, { code: "not_found" });
  const answer = await rpc<ArtifactDeleteAnswer>(call, "artifactDelete", () =>
    run(call).artifactDelete({ caller: call.caller, name, jobId }),
  );
  if (!answer) return busy();
  if (!answer.ok) return refused(call, answer);
  return twirpAnswer({ ok: true, artifact_id: String(answer.id) });
}
