import {
  answersNothing,
  IDEMPOTENCY_KEY,
  type OperationDef,
  openApiDocument,
  pagedByTotal,
  registry,
} from "@fyrden/api-contract";
import type { Context, Hono, MiddlewareHandler } from "hono";
import type { ContentfulStatusCode, StatusCode } from "hono/utils/http-status";
import { admitAnonymous, anonymousReads, clientIpOf } from "../anonymous/access.js";
import { ANONYMOUS_HANDLERS, asPublicReader } from "../anonymous/operations.js";
import { MAX_JSON_BODY_BYTES, readBoundedBody } from "../http/body.js";
import { NO_STORE, notModified } from "../http/cache.js";
import { problem, problemResponse } from "../http/problem.js";
import { type AuthVariables, requireAuth, SESSION_HEADER } from "../middleware/auth.js";
import { bearerChallenge } from "../oauth/resources.js";
import {
  type AnonymousOpContext,
  type AnonymousOpHandler,
  executeAnonymousOperation,
  executeOperation,
  type OpContext,
  type OpHandler,
  type OpResult,
  sessionRefusal,
} from "../ops/execute.js";
import { handlers } from "../ops/handlers.js";
import { pageLinks } from "./links.js";

export const API_PREFIX = "/api";
/**
 * Every operation also answers at this prefix. Stock gh using it for
 * GitHub Enterprise Server hosts is an unverified compatibility assumption.
 */
export const API_V3_PREFIX = "/api/v3";
export const API_VERSION = "0.0.0";

type AppContext = Context<{ Bindings: Env; Variables: AuthVariables }>;

export function opContext(c: AppContext): OpContext {
  const originHeader = c.req.header("Origin");
  const clientIp = clientIpOf(c);
  return {
    env: c.env,
    auth: c.get("auth"),
    authState: c.get("authState"),
    ...(clientIp !== undefined && { clientIp }),
    log: c.get("log"),
    metrics: c.get("metrics"),
    requestId: c.get("requestId"),
    requestHost: new URL(c.req.url).hostname,
    requestOrigin: new URL(c.req.url).origin,
    ...(originHeader !== undefined && { originHeader }),
    receivedAt: c.get("receivedAt"),
    waitUntil: (p) => c.executionCtx.waitUntil(p),
  };
}

export function operationHandler(op: OperationDef): OpHandler<OperationDef> {
  return handlers[op.id as keyof typeof handlers] as unknown as OpHandler<OperationDef>;
}

type ReadResult =
  | { ok: true; input: unknown }
  | { ok: false; status: 400 | 413 | 422; code: string; detail: string };

const utf8 = new TextDecoder();

/**
 * Path parameters every operation compares ignoring the case of ASCII
 * letters: handles (accounts, agents, owners, organizations, users),
 * repository names, Actions secret and variable names (ASCII only), and
 * label names, which keep other letters' case (`É` and `é` are two labels).
 * File paths, refs, tags, workflow files and the rest compare exactly.
 */
const CASE_INSENSITIVE_PARAMS: ReadonlySet<string> = new Set([
  "account",
  "agent",
  "owner",
  "repo",
  "org",
  "username",
  "template_owner",
  "template_repo",
  "name",
  "secret_name",
]);

const foldAscii = (text: string) => text.replace(/[A-Z]/g, (c) => c.toLowerCase());

/**
 * An operation's input: path parameters over the query (GET) or the JSON
 * body. An empty body is an empty object; any other body must be a JSON
 * object, so a malformed request never runs with every field defaulted.
 */
async function readInput(c: AppContext, op: OperationDef): Promise<ReadResult> {
  const params = c.req.param() as Record<string, string>;
  if (op.method === "GET") return { ok: true, input: { ...c.req.query(), ...params } };
  const raw = await readBoundedBody(c.req.raw, MAX_JSON_BODY_BYTES);
  if (!raw)
    return {
      ok: false,
      status: 413,
      code: "body_too_large",
      detail: `The request body is larger than ${MAX_JSON_BODY_BYTES} bytes.`,
    };
  const text = utf8.decode(raw);
  if (text.trim() === "") return { ok: true, input: { ...params } };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return {
      ok: false,
      status: 400,
      code: "invalid_json",
      detail: "The request body is not valid JSON.",
    };
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return {
      ok: false,
      status: 422,
      code: "invalid_input",
      detail: "The request body must be a JSON object.",
    };
  }
  // A body naming another resource than its path (GitHub's variable PATCH renames by `name`;
  // Fyrden renames nothing this way) is refused, not silently overridden by the path. A string
  // must match exactly, or ignoring ASCII case for a parameter every operation compares so; a number
  // must be the path's number; any other value is refused.
  for (const [key, value] of Object.entries(params)) {
    if (!Object.hasOwn(body, key)) continue;
    const sent = (body as Record<string, unknown>)[key];
    const same =
      typeof sent === "string"
        ? CASE_INSENSITIVE_PARAMS.has(key)
          ? foldAscii(sent) === foldAscii(value)
          : sent === value
        : typeof sent === "number" && value.trim() !== "" && Number(value) === sent;
    if (!same)
      return {
        ok: false,
        status: 422,
        code: "invalid_input",
        detail: `The body's ${key} is not the path's: it cannot be changed here.`,
      };
  }
  return { ok: true, input: { ...body, ...params } };
}

async function etagOf(body: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  const hex = [...new Uint8Array(digest).slice(0, 16)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `"${hex}"`;
}

/**
 * An answer with an ETag of its body, or 304 when the request's
 * `If-None-Match` matches. It is the caller's own: shared caches keep
 * none, and a client revalidates before reusing it.
 */
async function respondWithEtag(c: AppContext, output: unknown, status: number): Promise<Response> {
  const body = JSON.stringify(output);
  const etag = await etagOf(body);
  const caching = { "Cache-Control": "private, no-cache" };
  return (
    notModified(c.req.raw, etag, caching) ??
    c.body(body, status as ContentfulStatusCode, {
      ...caching,
      ETag: etag,
      "Content-Type": "application/json",
    })
  );
}

function problemHeaders(c: AppContext, code: string): Record<string, string> {
  switch (code) {
    case "idempotency_key_in_use":
      return { "Retry-After": "5" };
    case "invalid_token":
      return {
        "WWW-Authenticate": bearerChallenge(new URL(c.req.url).origin, "api", "invalid_token"),
      };
    default:
      return {};
  }
}

function respond(c: AppContext, op: OperationDef, result: OpResult): Response | Promise<Response> {
  const headers: Record<string, string> = result.replayed ? { "Idempotent-Replayed": "true" } : {};
  if (!result.ok) {
    return problemResponse(c, result.problem, {
      ...problemHeaders(c, result.problem.code),
      ...headers,
    });
  }
  if (op.etag) return respondWithEtag(c, result.output, result.status ?? op.successStatus ?? 200);
  // Nothing to answer: no body (a replay of it too), except a 201's `{}`, as
  // GitHub's: clients such as `gh` decode the body of every answer but a 204.
  if (answersNothing(op)) {
    const status = (result.status ?? op.successStatus ?? 204) as StatusCode;
    return status === 201 ? c.json({}, 201, headers) : c.body(null, status, headers);
  }
  // A secret (a new token) is shown once: no cache keeps it.
  return c.json(
    result.output as Record<string, unknown>,
    (result.status ?? op.successStatus ?? 200) as ContentfulStatusCode,
    op.secretResponse ? { ...NO_STORE, ...headers } : headers,
  );
}

function pageLinkHeader(
  c: AppContext,
  op: OperationDef,
  input: unknown,
  result: Extract<OpResult, { ok: true }>,
): string | undefined {
  if (!pagedByTotal(op)) return undefined;
  const read = op.input.safeParse(input);
  if (!read.success) return undefined;
  const { page, per_page: perPage } = read.data as { page: number; per_page: number };
  const total = result.total ?? (result.output as { total_count: number }).total_count;
  return pageLinks(new URL(c.req.url), page, perPage, total);
}

/**
 * The operations of a chunked upload session: git's transport, where a git
 * token is taken as git takes it (`fyrden push --chunked` sends one, and
 * cannot send DPoP proofs).
 */
const GIT_TRANSPORT = new Set([
  "uploads.create",
  "uploads.get",
  "uploads.complete",
  "uploads.abort",
]);

const gitTransport = (op: OperationDef) => ({ git: GIT_TRANSPORT.has(op.id) });

const noStoreWhenAsked =
  (op: OperationDef): MiddlewareHandler =>
  async (c, next) => {
    await next();
    if (op.noStore) c.res.headers.set("Cache-Control", "private, no-store");
  };

export function anonymousContext(c: AppContext, clientIp: string): AnonymousOpContext {
  return {
    env: c.env,
    log: c.get("log"),
    metrics: c.get("metrics"),
    requestId: c.get("requestId"),
    requestHost: new URL(c.req.url).hostname,
    requestOrigin: new URL(c.req.url).origin,
    caller: { kind: "anonymous", clientIp },
    waitUntil: (p) => c.executionCtx.waitUntil(p),
  };
}

/**
 * How REST serves `op` to an anonymous caller: its own anonymous handler,
 * else, for a `publicRead` operation, its handler as a public reader
 * (`asPublicReader`); undefined for every other operation.
 */
function anonymousHandlerOf(
  op: OperationDef,
  handler: OpHandler<OperationDef>,
): AnonymousOpHandler<OperationDef> | undefined {
  const own = ANONYMOUS_HANDLERS[op.id];
  if (own !== undefined) return own;
  return op.publicRead === true ? asPublicReader(handler) : undefined;
}

/**
 * An operation an anonymous caller may make, where the deployment serves
 * anonymous reads (`anonymousReads`): a request with no credential at all
 * (no `Authorization`, no session header) and a client address runs it
 * anonymously, after that address's limit and before any storage read.
 * Anything else goes on to `requireAuth`, as without the setting: a
 * credential presented, valid or not, is never taken as anonymous.
 */
const anonymousWhenAllowed =
  (
    op: OperationDef,
    handler: AnonymousOpHandler<OperationDef> | undefined,
  ): MiddlewareHandler<{ Bindings: Env; Variables: AuthVariables }> =>
  async (c, next) => {
    if (handler === undefined || !anonymousRequest(c)) return next();
    const clientIp = clientIpOf(c);
    if (clientIp === undefined) return next();
    if (!(await admitAnonymous(c.env, clientIp)))
      return problem(c, 429, "rate_limited", "Too many requests from this address.", {
        "Retry-After": "60",
      });
    const read = await readInput(c, op);
    if (!read.ok) return problem(c, read.status, read.code, read.detail);
    const result = await executeAnonymousOperation(
      op,
      handler,
      anonymousContext(c, clientIp),
      read.input,
    );
    return respond(c, op, result);
  };

/**
 * A GET with no credential at all where the deployment serves anonymous
 * reads: a malformed `Authorization` or session header is no anonymous
 * request, nor is a HEAD.
 */
export const anonymousRequest = (c: AppContext) =>
  c.req.method === "GET" &&
  c.req.header("Authorization") === undefined &&
  c.req.header(SESSION_HEADER) === undefined &&
  anonymousReads(c.env);

/** An anonymous request's answer is never stored: success, refusal or failure. */
const anonymousNoStore =
  (
    handler: AnonymousOpHandler<OperationDef> | undefined,
  ): MiddlewareHandler<{ Bindings: Env; Variables: AuthVariables }> =>
  async (c, next) => {
    await next();
    if (handler !== undefined && anonymousRequest(c))
      for (const [name, value] of Object.entries(NO_STORE)) c.res.headers.set(name, value);
  };

export function mountRest(app: Hono<{ Bindings: Env; Variables: AuthVariables }>): void {
  app.get(`${API_PREFIX}/openapi.json`, (c) =>
    c.json(
      openApiDocument(registry, {
        version: API_VERSION,
        serverUrl: new URL(API_PREFIX, c.req.url).href,
      }),
    ),
  );

  for (const op of registry as readonly OperationDef[])
    mountOperation(app, op, operationHandler(op));
}

export function mountOperation(
  app: Hono<{ Bindings: Env; Variables: AuthVariables }>,
  op: OperationDef,
  handler: OpHandler<OperationDef>,
): void {
  const path = op.path.replace(/\{([a-z_]+)\+\}/g, ":$1{.+}").replace(/\{([a-z_]+)\}/g, ":$1");
  const anonymous = anonymousHandlerOf(op, handler);
  app.on(
    op.method,
    [API_PREFIX + path, API_V3_PREFIX + path],
    noStoreWhenAsked(op),
    anonymousNoStore(anonymous),
    anonymousWhenAllowed(op, anonymous),
    requireAuth("by-method", "api", gitTransport(op)),
    async (c) => {
      // Before the body or its key are looked at (as the executor would, after them).
      const refused = sessionRefusal(op, c.get("auth"));
      if (refused) return problem(c, 403, refused.code, refused.detail);
      const read = await readInput(c, op);
      if (!read.ok) return problem(c, read.status, read.code, read.detail);
      const key = op.idempotency === "key" ? c.req.header("Idempotency-Key") : undefined;
      if (key !== undefined && !IDEMPOTENCY_KEY.test(key))
        return problem(
          c,
          422,
          "invalid_idempotency_key",
          "An Idempotency-Key is 1-255 visible ASCII characters, with no spaces.",
        );
      const result = await executeOperation(op, handler, opContext(c), read.input, {
        ...(key !== undefined && { idempotencyKey: key }),
      });
      const res = await respond(c, op, result);
      const link = result.ok ? pageLinkHeader(c, op, read.input, result) : undefined;
      if (link !== undefined) res.headers.set("Link", link);
      return res;
    },
  );
}
