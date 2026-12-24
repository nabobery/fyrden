import type { TokenRecord } from "@fyrden/adapters-cloudflare/auth";
import type { Logger, Metrics } from "@fyrden/adapters-cloudflare/obs";
import {
  type FyrdenRegistry,
  type Input,
  makeProblem,
  type OperationDef,
  type Output,
  type Problem,
  type ProblemInit,
} from "@fyrden/api-contract";
import {
  checkOperation,
  isPermission,
  isScope,
  type Permission,
  permissionDef,
} from "@fyrden/domain";
import type { AuthState } from "../middleware/auth.js";
import { MAINTENANCE_RETRY_MS, readModelMaintenance } from "../read-model/maintenance.js";
import { PublicReads } from "../repos/public-reads.js";
import {
  type Claim,
  finishIdempotent,
  outcomeOf,
  requestHash,
  startIdempotent,
} from "../rest/idempotency.js";

/**
 * Who calls an operation: a verified credential, or (where the deployment
 * serves anonymous reads) no credential at all, known only by its address.
 */
export type OpCaller =
  | { readonly kind: "token"; readonly auth: TokenRecord; readonly authState: AuthState }
  | { readonly kind: "anonymous"; readonly clientIp: string };

/** What an operation handler for an anonymous caller receives: no credential to act on. */
export interface AnonymousOpContext {
  env: Env;
  log: Logger;
  metrics: Metrics;
  requestId: string;
  requestHost: string;
  requestOrigin: string;
  caller: Extract<OpCaller, { kind: "anonymous" }>;
  waitUntil(promise: Promise<unknown>): void;
}

export type AnonymousOpHandler<D extends OperationDef> = (
  ctx: AnonymousOpContext,
  input: Input<D>,
) => Promise<Output<D>>;

/** What every operation handler receives, whichever surface (REST or MCP) called it. */
export interface OpContext {
  env: Env;
  auth: TokenRecord;
  authState: AuthState;
  /** The client's address as Cloudflare saw it (`CF-Connecting-IP`). Absent without one. */
  clientIp?: string;
  log: Logger;
  metrics: Metrics;
  requestId: string;
  /** The hostname the request arrived on (this deployment's own host). */
  requestHost: string;
  /** The origin (scheme, host and port) the request arrived on, for links back to this API. */
  requestOrigin: string;
  /** The request's `Origin` header: the page a browser sent it from. Absent without one. */
  originHeader?: string;
  /** When the request arrived, before anything awaited (milliseconds since the epoch). */
  receivedAt?: number;
  /**
   * This execution's claim of its `Idempotency-Key`: the same for a replay
   * within the key's window, new once it passed. Absent without a key.
   */
  idempotencyClaim?: string;
  /**
   * Where the operation declares `publicRead`: `repoFor` lets a public
   * repository be read without a role, and the executor answers only once
   * those reads stand (`PublicReads.stand`).
   */
  publicReads?: PublicReads;
  waitUntil(promise: Promise<unknown>): void;
}

/**
 * What a handler returns for an operation whose outcome decides its status
 * (`successStatuses`): the status and the output, apart.
 */
export class StatusResult<S extends number = number, O = unknown> {
  // Private, so a plain object of the same shape does not satisfy the type; `is` checks it.
  readonly #brand = true;

  constructor(
    readonly status: S,
    readonly output: O,
  ) {}

  static is(value: unknown): value is StatusResult {
    return typeof value === "object" && value !== null && #brand in value;
  }
}

export const statusResult = <const S extends number, O>(status: S, output: O): StatusResult<S, O> =>
  new StatusResult(status, output);

/** What a handler returns for a `countedList` operation: a page's items, and how many there are in all. */
export class ListResult<O = unknown> {
  readonly #brand = true;

  constructor(
    readonly items: O,
    readonly total: number,
  ) {}

  static is(value: unknown): value is ListResult {
    return typeof value === "object" && value !== null && #brand in value;
  }
}

export const listResult = <O>(items: O, total: number): ListResult<O> =>
  new ListResult(items, total);

/**
 * A handler's answer: the output, for an operation with `successStatuses`
 * one of them with it, for a `countedList` one its total with it.
 */
export type HandlerOutput<D extends OperationDef> = D extends {
  readonly successStatuses: readonly (infer S extends number)[];
}
  ? StatusResult<S, Output<D>>
  : D extends { readonly countedList: true }
    ? ListResult<Output<D>>
    : Output<D>;

export type OpHandler<D extends OperationDef> = (
  ctx: OpContext,
  input: Input<D>,
) => Promise<HandlerOutput<D>>;

export type Handlers = { [D in FyrdenRegistry[number] as D["id"]]: OpHandler<D> };

export type OpResult =
  | { ok: true; output: unknown; replayed?: true; status?: number; total?: number }
  | { ok: false; problem: Problem; replayed?: true };

/**
 * An expected failure a handler reports (a taken handle, a missing user). The
 * executor turns it into a problem document; any other exception is a bug.
 */
export class OperationError extends Error {
  override name = "OperationError";
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 405 | 409 | 410 | 422 | 429 | 503,
    readonly code: string,
    detail: string,
    /** Where the client starts over (for an expired cursor). */
    readonly resync?: string,
    /** For `stale`: the version it is at now. */
    readonly currentVersion?: number,
    /** With a 429 or a 503: seconds to wait before trying again. */
    readonly retryAfter?: number,
    /** With a refusal lasting until a known time: when to try again (Unix ms). */
    readonly retryAt?: number,
    /** With a refusal that says which check refused it (diagnostic). */
    readonly reason?: string,
    /** With a refusal of several things at once: each one. */
    readonly errors?: readonly Readonly<Record<string, string | number | null>>[],
  ) {
    super(detail);
  }
}

function fail(
  ctx: Pick<OpContext, "requestId">,
  status: number,
  code: string,
  detail: string,
  extra: Pick<
    ProblemInit,
    | "missingPermission"
    | "resync"
    | "currentVersion"
    | "retryAfter"
    | "retryAt"
    | "reason"
    | "errors"
  > = {},
): OpResult {
  return {
    ok: false,
    problem: makeProblem({ status, code, detail, requestId: ctx.requestId, ...extra }),
  };
}

/**
 * Why an operation refuses a credential before anything else: its
 * permission is a web session's only and the credential is not one.
 * Undefined when it does not.
 */
export function sessionRefusal(
  op: OperationDef,
  auth: Pick<TokenRecord, "type">,
  name: string = op.id,
): { code: string; detail: string } | undefined {
  if (!isPermission(op.permission) || permissionDef(op.permission).sessionOnly !== true) return;
  if (auth.type === "ses") return;
  return {
    code: "session_required",
    detail: `${name} is done from Fyrden's web pages, signed in, with no token.`,
  };
}

/**
 * Seconds a token waits after the operation rate limits refuse it: their
 * period, as `wrangler.jsonc` sets it for `RATE_LIMIT_READ`, `_WRITE` and
 * `_EXPENSIVE`. The binding answers only whether a request may go on
 * (https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/),
 * so no remaining count is known.
 */
export const RATE_LIMIT_RETRY_AFTER_S = 60;

/** Whose budget a request spends: a token's own, or the token it was minted from (minting more resets nothing). */
export function rateLimitKey(auth: Pick<TokenRecord, "id" | "sourceId">): string {
  return auth.sourceId ?? auth.id;
}

export function rateLimiter(
  env: Pick<Env, "RATE_LIMIT_READ" | "RATE_LIMIT_WRITE" | "RATE_LIMIT_EXPENSIVE">,
  rateClass: OperationDef["rateLimit"],
): RateLimit {
  switch (rateClass) {
    case "read":
      return env.RATE_LIMIT_READ;
    case "write":
      return env.RATE_LIMIT_WRITE;
    case "expensive":
      return env.RATE_LIMIT_EXPENSIVE;
  }
}

/**
 * Whether the caller may call an operation with this permission at all: its
 * principal type and its token's scopes, and for instance permissions the
 * whole check. The handler checks repository and account permissions again,
 * completely, once it has resolved the repository or account.
 */
export function hasPermission(
  permission: OperationDef["permission"],
  auth: Pick<TokenRecord, "principalType" | "isInstanceAdmin" | "scopes">,
): boolean {
  return checkOperation(permission, {
    actorType: auth.principalType,
    isInstanceAdmin: auth.isInstanceAdmin,
    scopes: auth.scopes,
  }).allow;
}

/**
 * The scope a token lacks for `op`: one a token may carry, for a principal
 * type, credential and delegation `op` takes, and not an instance permission
 * its principal does not hold. Undefined otherwise.
 */
function missingScope(
  op: OperationDef,
  auth: Pick<TokenRecord, "type" | "principalType" | "isInstanceAdmin" | "scopes" | "grantId">,
): Permission | undefined {
  if (!isScope(op.permission) || sessionRefusal(op, auth) !== undefined) return;
  if (!op.principals.includes(auth.principalType)) return;
  if (op.refusesDelegated && auth.grantId !== null) return;
  if (permissionDef(op.permission).resource === "instance" && !auth.isInstanceAdmin) return;
  const decision = checkOperation(op.permission, {
    actorType: auth.principalType,
    isInstanceAdmin: auth.isInstanceAdmin,
    scopes: auth.scopes,
  });
  return !decision.allow && decision.reason === "scope" ? op.permission : undefined;
}

/**
 * The request's credential as the directory's primary has it now (the
 * request's own record when it was verified there): what a write, or a
 * read that must see revocation at once, goes on. A refusal says why, as a
 * 401 answers it.
 */
export async function reverified(
  ctx: Pick<OpContext, "auth" | "authState">,
): Promise<
  | { readonly ok: true; readonly record: TokenRecord }
  | { readonly ok: false; readonly code: string; readonly detail: string }
> {
  if (ctx.authState.mode !== "read") return { ok: true, record: ctx.auth };
  const fresh = await ctx.authState.verifyForWrite();
  if (!fresh.ok)
    return {
      ok: false,
      code: "invalid_token",
      detail: "The token is invalid, expired or revoked.",
    };
  // An owner may have required DPoP since the cached answer (a bound token's proof was
  // checked); a git token is exempt only where git uses it, never here.
  if (fresh.record.requiresDpop && fresh.record.dpopJkt === null)
    return {
      ok: false,
      code: "invalid_dpop_proof",
      detail: "This token needs a valid DPoP proof (RFC 9449).",
    };
  return { ok: true, record: fresh.record };
}

function success(op: OperationDef, answer: unknown): OpResult {
  if (op.countedList) {
    if (!ListResult.is(answer))
      throw new Error(`${op.id} is a countedList but answered without a total`);
    const items = op.output.parse(answer.items) as unknown[];
    if (!Number.isSafeInteger(answer.total) || answer.total < items.length)
      throw new Error(`${op.id} answered a total of ${answer.total} for ${items.length} items`);
    return { ok: true, output: items, total: answer.total };
  }
  if (ListResult.is(answer)) throw new Error(`${op.id} answered a total but is no countedList`);
  if (op.successStatuses === undefined) {
    if (StatusResult.is(answer))
      throw new Error(`${op.id} answered status ${answer.status} but declares no successStatuses`);
    return { ok: true, output: op.output.parse(answer) };
  }
  if (!StatusResult.is(answer))
    throw new Error(`${op.id} declares successStatuses but answered without a status`);
  if (!op.successStatuses.some((status) => status === answer.status))
    throw new Error(`${op.id} answered status ${answer.status}, which it does not declare`);
  return { ok: true, output: op.output.parse(answer.output), status: answer.status };
}

/**
 * Runs one operation for any surface (REST or MCP), so they cannot drift:
 * rate limit, write re-verification, principal-type and permission checks,
 * input validation, handler, and output validation.
 */
export async function executeOperation(
  op: OperationDef,
  handler: OpHandler<OperationDef>,
  ctx: OpContext,
  rawInput: unknown,
  options: {
    /** A REST write's `Idempotency-Key`, checked once the request may run at all. */
    readonly idempotencyKey?: string;
    /** What refusals call the operation: its MCP tool name over MCP; its id by default. */
    readonly name?: string;
    /**
     * `false`: a `publicRead` operation refuses a caller with no role on the
     * repository, as it would were the repository private.
     */
    readonly publicRead?: false;
    /**
     * Told when the permission check decides, before input is parsed or the
     * handler runs: the scope the token lacks when that alone refuses it
     * (`missingScope`: authorizing again with it can succeed), else nothing.
     * Not told when a check before it refuses.
     */
    readonly onPermission?: (insufficientScope: Permission | undefined) => void;
  } = {},
): Promise<OpResult> {
  const name = options.name ?? op.id;
  const refused = sessionRefusal(op, ctx.auth, name);
  if (refused) return fail(ctx, 403, refused.code, refused.detail);

  // A write may write the read model (directly or through what it starts): none while its
  // maintenance holds ordinary work back.
  if (op.method !== "GET" && !op.duringMaintenance && readModelMaintenance(ctx.env))
    return fail(
      ctx,
      503,
      "read_model_maintenance",
      "Writes are paused for maintenance. Try again later.",
      { retryAfter: MAINTENANCE_RETRY_MS / 1000 },
    );

  // Keyed by token (or its source) id, which re-verification cannot change, so
  // a flood is limited before it drives D1 primary lookups.
  if (!(await rateLimiter(ctx.env, op.rateLimit).limit({ key: rateLimitKey(ctx.auth) })).success) {
    return fail(ctx, 429, "rate_limited", "Too many requests for this token.", {
      retryAfter: RATE_LIMIT_RETRY_AFTER_S,
    });
  }

  // A write (and a read that asks for it) must see revocation immediately, even if the request
  // was verified from the read cache (MCP verifies every call in read mode).
  // From here on, everything uses the record the primary returned.
  let auth = ctx.auth;
  let authState = ctx.authState;
  if (op.method !== "GET" || op.freshAuth) {
    const fresh = await reverified(ctx);
    if (!fresh.ok) return fail(ctx, 401, fresh.code, fresh.detail);
    auth = fresh.record;
    // Verified on the primary: a handler's own `reverified` takes it as it is.
    authState = { ...authState, record: auth, mode: "write" };
  }

  if (!op.principals.includes(auth.principalType)) {
    return fail(
      ctx,
      403,
      "principal_type_not_allowed",
      `${auth.principalType} principals cannot call ${name}.`,
    );
  }

  if (!hasPermission(op.permission, auth)) {
    options.onPermission?.(missingScope(op, auth));
    return fail(ctx, 403, "missing_permission", `${name} needs the ${op.permission} permission.`, {
      missingPermission: op.permission,
    });
  }
  options.onPermission?.(undefined);

  const input = op.input.safeParse(rawInput);
  if (!input.success) {
    const detail = input.error.issues
      .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
      .join("; ");
    return fail(ctx, 422, "invalid_input", detail);
  }
  let claim: Claim | undefined;
  if (options.idempotencyKey !== undefined && op.idempotency === "key") {
    const start = await startIdempotent(
      ctx.env,
      {
        tokenId: auth.id,
        key: options.idempotencyKey,
        opId: op.id,
        hash: await requestHash(op.id, input.data),
        now: Date.now(),
      },
      ctx.metrics,
    );
    if (start.kind === "refuse") return fail(ctx, start.status, start.code, start.detail);
    if (start.kind === "replay")
      return start.status >= 400
        ? { ok: false, problem: start.body as Problem, replayed: true }
        : { ok: true, output: start.body, status: start.status, replayed: true };
    claim = start.claim;
  }
  const publicReads =
    op.publicRead === true && options.publicRead !== false ? new PublicReads() : undefined;
  // Security: a public read answers, a failure included, only once the repository is still
  // public as it was when the caller was let in; else as for a missing repository.
  const unstood = async () =>
    publicReads !== undefined &&
    !publicReads.empty &&
    !(await publicReads.stand(ctx.env, ctx.metrics));
  const missing = () => {
    const { owner, repo } = input.data as { owner: string; repo: string };
    return fail(ctx, 404, "repo_not_found", `No repository ${owner}/${repo} was found.`);
  };
  let result: OpResult;
  try {
    const output = await handler(
      {
        ...ctx,
        auth,
        authState,
        ...(publicReads && { publicReads }),
        ...(claim && { idempotencyClaim: claim.claimId }),
      },
      input.data,
    );
    result = (await unstood()) ? missing() : success(op, output);
  } catch (error) {
    if (await unstood()) return missing();
    if (!(error instanceof OperationError)) {
      // It may have taken effect: retries with its key are refused, not run.
      if (claim)
        await finishIdempotent(ctx.env, claim, { kind: "unknown" }, ctx.metrics).catch(() => {});
      throw error;
    }
    result = fail(ctx, error.status, error.code, error.message, {
      ...(error.resync !== undefined && { resync: error.resync }),
      ...(error.currentVersion !== undefined && { currentVersion: error.currentVersion }),
      ...(error.retryAfter !== undefined && { retryAfter: error.retryAfter }),
      ...(error.retryAt !== undefined && { retryAt: error.retryAt }),
      ...(error.reason !== undefined && { reason: error.reason }),
      ...(error.errors !== undefined && { errors: error.errors }),
    });
  }
  if (claim) await finishIdempotent(ctx.env, claim, outcomeOf(op, result), ctx.metrics);
  return result;
}

/**
 * Runs an operation for an anonymous caller, whom the surface already let
 * in (the deployment serves anonymous reads, and the client's address was
 * under its limit). Only a read that declares `publicRead` and has an
 * anonymous handler runs; the handler answers from the repository object
 * whether the repository is public now. No token's budget, permission or
 * principal type applies, since there is none.
 */
export async function executeAnonymousOperation(
  op: OperationDef,
  handler: AnonymousOpHandler<OperationDef> | undefined,
  ctx: AnonymousOpContext,
  rawInput: unknown,
): Promise<OpResult> {
  if (handler === undefined || op.method !== "GET" || op.publicRead !== true)
    return fail(ctx, 401, "unauthenticated", "A token is required.");
  const input = op.input.safeParse(rawInput);
  if (!input.success) {
    const detail = input.error.issues
      .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
      .join("; ");
    return fail(ctx, 422, "invalid_input", detail);
  }
  try {
    return success(op, await handler(ctx, input.data));
  } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    return fail(ctx, error.status, error.code, error.message, {
      ...(error.retryAfter !== undefined && { retryAfter: error.retryAfter }),
    });
  }
}
