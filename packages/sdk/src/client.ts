import type { DpopKey } from "./dpop.ts";
import { OPERATIONS, type Operations } from "./generated.ts";

export type OperationId = keyof Operations;
export type InputOf<K extends OperationId> = Operations[K]["input"];
export type OutputOf<K extends OperationId> = Operations[K]["output"];

type Paged = {
  [K in OperationId]: (typeof OPERATIONS)[K] extends { readonly items: string } ? K : never;
}[OperationId];

/**
 * One item of a paginated operation's pages (for a union of operations,
 * any of theirs; for an answer that is a union, the variant that pages).
 */
export type ItemOf<K extends Paged> = K extends Paged
  ? (typeof OPERATIONS)[K] extends { readonly items: infer F extends string }
    ? Extract<OutputOf<K>, { readonly [P in F]: unknown }>[F] extends readonly (infer I)[]
      ? I
      : never
    : never
  : never;

type AllOf<U> = (U extends unknown ? (u: U) => void : never) extends (all: infer I) => void
  ? I
  : never;

/** A refusal from the API: its problem document (RFC 9457), typed. */
export class FyrdenError extends Error {
  override name = "FyrdenError";
  readonly status: number;
  /** The problem's stable code (`repo_not_found`, `name_taken`, ...). */
  readonly code: string;
  readonly detail: string;
  readonly requestId: string | undefined;
  /** The permission the token lacked, for `missing_permission`. */
  readonly missingPermission: string | undefined;
  /** Where to start over, for `cursor_expired` (a REST path). */
  readonly resync: string | undefined;
  /** For `stale` (Fyrden's): the version it is at now. */
  readonly currentVersion: number | undefined;
  /** With a 429 or a 503: seconds to wait before asking again (`retry_after`, or the `Retry-After` header). */
  readonly retryAfter: number | undefined;
  /**
   * With a refusal of several things at once, each one: `invalid_inputs`
   * (`input`, `message`), `invalid_workflow` (`code`, `feature`, `path`,
   * `line`, `column`, `message`).
   */
  readonly errors: readonly Readonly<Record<string, string | number | null>>[] | undefined;
  /** With a refusal lasting until a known time (a spent daily allowance): when to ask again, Unix ms (`retry_at`). */
  readonly retryAt: number | undefined;

  constructor(
    status: number,
    code: string,
    detail: string,
    requestId: string | undefined,
    missingPermission: string | undefined,
    resync?: string,
    currentVersion?: number,
    retryAfter?: number,
    errors?: readonly Readonly<Record<string, string | number | null>>[],
    retryAt?: number,
  ) {
    super(`${code}: ${detail}`);
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.requestId = requestId;
    this.missingPermission = missingPermission;
    this.resync = resync;
    this.currentVersion = currentVersion;
    this.retryAfter = retryAfter;
    this.errors = errors;
    this.retryAt = retryAt;
  }
}

export interface ClientOptions {
  /** The API's base URL, `https://<host>/api`. */
  readonly baseUrl: string;
  /** The token sent as `Authorization: Bearer`, or a function giving it (refreshed tokens). */
  readonly token?: string | (() => string | Promise<string>);
  /**
   * The key a DPoP-bound token is bound to: the token is then sent as
   * `Authorization: DPoP` with a fresh proof on every request.
   */
  readonly dpop?: DpopKey;
  /** Defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
  /** The clock a `Retry-After` date is read against, in milliseconds; `Date.now` by default. */
  readonly now?: () => number;
}

export interface CallOptions {
  /** For a write: the key a retry reuses to get the first answer (one is made when absent). */
  readonly idempotencyKey?: string;
  readonly signal?: AbortSignal;
}

/**
 * A typed client: `call("repos.create", { name })` sends the operation as
 * its REST route (path parameters in the path, the rest in the query for
 * GET or the JSON body otherwise); writes carry an `Idempotency-Key`.
 */
export class FyrdenClient {
  readonly #options: ClientOptions;
  readonly #base: string;
  readonly #fetch: typeof fetch;

  constructor(options: ClientOptions) {
    this.#options = options;
    // A loop, not /\/+$/: that regex is quadratic on many slashes that do not
    // end the string, and the base URL is whatever the caller passes.
    let end = options.baseUrl.length;
    while (end > 0 && options.baseUrl.charCodeAt(end - 1) === 0x2f) end--;
    this.#base = options.baseUrl.slice(0, end);
    this.#fetch = options.fetch ?? ((...args) => fetch(...args));
  }

  async call<K extends OperationId>(
    id: K,
    input: InputOf<K>,
    options: CallOptions = {},
  ): Promise<OutputOf<K>> {
    const op = OPERATIONS[id];
    const fields = { ...(input as Record<string, unknown>) };
    let path: string = op.path;
    for (const name of op.pathParams) {
      const value = fields[name];
      delete fields[name];
      if (value === undefined || value === null) throw new TypeError(`${id} needs ${name}`);
      const text = String(value);
      // A URL resolves `.` and `..` segments: one could address another route.
      if (text.split("/").some((segment) => segment === "." || segment === ".."))
        throw new TypeError(`${id}: ${name} may not hold a "." or ".." segment`);
      // A file path (`{path+}`) keeps its slashes. Any other greedy parameter (a ref, a tag, a
      // branch) goes as one encoded segment: raw, `feature/status` in `/commits/{ref+}` would be
      // taken by the longer route `/commits/{ref}/status`. The server decodes either.
      const greedy =
        name === "path"
          ? text.split("/").map(encodeURIComponent).join("/")
          : encodeURIComponent(text);
      path = path.replace(`{${name}+}`, greedy).replace(`{${name}}`, encodeURIComponent(text));
    }
    const url = new URL(`${this.#base}${path}`);
    const headers: Record<string, string> = { Accept: "application/json" };
    const token =
      typeof this.#options.token === "function" ? await this.#options.token() : this.#options.token;
    if (token && this.#options.dpop) {
      headers.Authorization = `DPoP ${token}`;
      headers.DPoP = await this.#options.dpop.proof(op.method, url, token);
    } else if (token) headers.Authorization = `Bearer ${token}`;
    let body: string | undefined;
    if (op.method === "GET") {
      for (const [name, value] of Object.entries(fields))
        if (value !== undefined && value !== null) url.searchParams.set(name, String(value));
    } else {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(fields);
      if (op.idempotent) headers["Idempotency-Key"] = options.idempotencyKey ?? crypto.randomUUID();
    }
    const response = await this.#fetch(url, {
      method: op.method,
      headers,
      ...(body !== undefined && { body }),
      // A redirect would carry the token's proof, and a write's body, elsewhere: never followed.
      redirect: "manual",
      ...(options.signal && { signal: options.signal }),
    });
    refuseRedirect(response);
    const text = await response.text();
    if (!response.ok) {
      const problem = parseObject(text) ?? {};
      throw new FyrdenError(
        response.status,
        typeof problem.code === "string" ? problem.code : "http_error",
        typeof problem.detail === "string"
          ? problem.detail
          : `${response.status} ${response.statusText}`.trim(),
        typeof problem.request_id === "string" ? problem.request_id : undefined,
        typeof problem.missing_permission === "string" ? problem.missing_permission : undefined,
        typeof problem.resync === "string" ? problem.resync : undefined,
        typeof problem.current_version === "number" ? problem.current_version : undefined,
        retryAfterOf(problem, response, this.#options.now ?? Date.now),
        Array.isArray(problem.errors)
          ? (problem.errors as unknown[]).filter(
              (e): e is Record<string, string | number | null> =>
                typeof e === "object" && e !== null && !Array.isArray(e),
            )
          : undefined,
        typeof problem.retry_at === "number" &&
          Number.isSafeInteger(problem.retry_at) &&
          problem.retry_at >= 0
          ? problem.retry_at
          : undefined,
      );
    }
    // 204 and 205 never carry a body; an operation that answers nothing lists its other statuses.
    const noContent = (op as { readonly noContent?: readonly number[] }).noContent;
    if (response.status === 204 || response.status === 205 || noContent?.includes(response.status))
      return null as unknown as OutputOf<K>;
    return (text ? JSON.parse(text) : {}) as OutputOf<K>;
  }

  /**
   * Every item of a paginated operation, page after page (following
   * `next_cursor`, to the end stored so far for one that can grow); an answer without the paged field (a path that is a
   * file, not a directory) has no items.
   */
  async *paginate<K extends Paged>(
    id: K,
    input: Omit<AllOf<InputOf<K>>, "cursor">,
    options: Omit<CallOptions, "idempotencyKey"> = {},
  ): AsyncGenerator<ItemOf<K>> {
    const field = (OPERATIONS[id] as { readonly items?: string }).items;
    if (field === undefined) throw new TypeError(`${id} has no items to page: use call`);
    let cursor: string | null | undefined;
    do {
      // Once a page answered, its cursor carries on from where the start given (`after` an id,
      // `from` a row or the `tail`) began: the two are never sent together.
      const { after: _after, from: _from, tail: _tail, ...rest } = input as Record<string, unknown>;
      const page = (await this.call(
        id,
        (cursor ? { ...rest, cursor } : input) as InputOf<K>,
        options,
      )) as Record<string, unknown>;
      for (const item of (page[field] as ItemOf<K>[] | undefined) ?? []) yield item;
      const next = page.next_cursor as string | null | undefined;
      // A page that moved no further has reached the end there is so far (a running job's log).
      if (next === cursor) return;
      cursor = next;
    } while (cursor);
  }
}

/**
 * Throws for a redirect a request with `redirect: "manual"` got back (a
 * browser shows it as an opaque one, with status 0): its request is not
 * sent on.
 */
export function refuseRedirect(response: Response): void {
  if (
    (response.type as string) === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  )
    throw new FyrdenError(
      response.status,
      "redirected",
      "The server redirected; the request was not sent on.",
      undefined,
      undefined,
    );
}

/**
 * Whole seconds to wait: the problem's `retry_after` when it's a whole,
 * nonnegative number; else the `Retry-After` header, as seconds or as an
 * HTTP date read against `now` (RFC 9110, 10.2.3). A date already past is 0.
 * Anything else, a fraction, a negative, a number too large to hold exactly,
 * gives no wait.
 */
function retryAfterOf(
  problem: Record<string, unknown>,
  response: Response,
  now: () => number,
): number | undefined {
  const fromBody = problem.retry_after;
  if (typeof fromBody === "number" && Number.isSafeInteger(fromBody) && fromBody >= 0)
    return fromBody;
  const header = response.headers.get("Retry-After")?.trim();
  if (!header) return undefined;
  if (/^\d+$/.test(header)) {
    const seconds = Number(header);
    return Number.isSafeInteger(seconds) ? seconds : undefined;
  }
  // An HTTP date starts with the day of the week, in any of its three forms; a number with
  // a sign or a point doesn't. asctime's form names no zone, and is GMT.
  if (!/^[A-Za-z]{3}/.test(header)) return undefined;
  const asctime = /^[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d\d:\d\d:\d\d \d{4}$/.test(header);
  const at = Date.parse(asctime ? `${header} GMT` : header);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, Math.ceil((at - now()) / 1000));
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}
