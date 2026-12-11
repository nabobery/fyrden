import { setTimeout as wait } from "node:timers/promises";
import type { Caller } from "./config.ts";
import { type DirectResponse, directRequest } from "./direct.ts";

export interface Answer extends DirectResponse {
  /** From sending the request to the last byte of the answer. */
  readonly ms: number;
}

/** One REST call to `/api<path>` as `caller`, timed. Not retried. */
export async function call(
  caller: Caller,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer> {
  const started = performance.now();
  const res = await directRequest(new URL(`/api${path}`, caller.origin), {
    method,
    headers: {
      Authorization: `Bearer ${caller.token}`,
      ...(method !== "GET" && { "Idempotency-Key": crypto.randomUUID() }),
      ...(body !== undefined && { "Content-Type": "application/json" }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return { ...res, ms: performance.now() - started };
}

const SETUP_PATIENCE_MS = 5 * 60_000;
const DEFAULT_RETRY_AFTER_S = 10;

/**
 * A setup call (not measured): a 429 is waited out (its `Retry-After`, else
 * 10 s) and tried again with a new Idempotency-Key, for at most five minutes
 * in all.
 */
async function setup(caller: Caller, method: string, path: string, body?: unknown) {
  const giveUpAt = performance.now() + SETUP_PATIENCE_MS;
  for (;;) {
    const res = await call(caller, method, path, body);
    if (res.status !== 429 || performance.now() >= giveUpAt) return res;
    const seconds = Number(res.headers["retry-after"]);
    await wait(1000 * (Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_RETRY_AFTER_S));
  }
}

const MAX_PROBLEM_CODE = 100;

/**
 * The status and, from a problem-details body, its `code`, whole or not at
 * all: a body cut short could cut a token short, past what redaction finds.
 */
function refused(res: DirectResponse, what: string): Error {
  let code: unknown;
  try {
    code = (JSON.parse(res.body.toString("utf8")) as { code?: unknown }).code;
  } catch {}
  const shown = typeof code === "string" && code.length <= MAX_PROBLEM_CODE ? ` ${code}` : "";
  return new Error(`${what}: HTTP ${res.status}${shown}`);
}

export function json<T>(res: DirectResponse): T {
  return JSON.parse(res.body.toString("utf8")) as T;
}

async function expect<T>(res: Promise<DirectResponse>, status: number, what: string): Promise<T> {
  const answer = await res;
  if (answer.status !== status) throw refused(answer, what);
  return json<T>(answer);
}

export async function createRepo(caller: Caller, name: string): Promise<string> {
  const res = await call(caller, "POST", "/user/repos", { name });
  if (res.status !== 201) throw refused(res, `creating ${name}`);
  return json<{ full_name: string }>(res).full_name;
}

/** Deletes a repository the run made; returns the status (202 or 204 when accepted). */
export async function deleteRepo(caller: Caller, fullName: string): Promise<number> {
  return (await setup(caller, "DELETE", `/repos/${fullName}`)).status;
}

export async function openPull(
  caller: Caller,
  fullName: string,
  head: string,
  base: string,
): Promise<number> {
  const res = await call(caller, "POST", `/repos/${fullName}/pulls`, {
    title: "Load harness pull request",
    head,
    base,
  });
  if (res.status !== 201) throw refused(res, "opening a pull request");
  return json<{ number: number }>(res).number;
}

/**
 * The token a 201 answer holds. Refused by status, or as not JSON with a
 * token, and never with any of the body or of a parse error, which can quote
 * the body: the token is in it, and not yet known to redact.
 */
export function tokenFrom(answer: DirectResponse, what: string): string {
  if (answer.status !== 201) throw new Error(`${what}: HTTP ${answer.status}`);
  let token: unknown;
  try {
    token = (JSON.parse(answer.body.toString("utf8")) as { token?: unknown } | null)?.token;
  } catch {}
  if (typeof token !== "string" || token === "")
    throw new Error(`${what}: HTTP 201, the answer is not JSON with a token`);
  return token;
}

async function mintedToken(res: Promise<DirectResponse>, what: string): Promise<string> {
  return tokenFrom(await res, what);
}

/** A personal access token of the caller's own, with its rights, for a day. */
export function mintOwnToken(caller: Caller): Promise<string> {
  return mintedToken(
    setup(caller, "POST", "/user/tokens", { type: "pat", expires_in_days: 1 }),
    "minting a token",
  );
}

export interface CreatedUser {
  readonly id: string;
  readonly handle: string;
}

export function createUser(admin: Caller, handle: string): Promise<CreatedUser> {
  return expect<CreatedUser>(
    setup(admin, "POST", "/admin/users", { handle }),
    201,
    `creating user ${handle}`,
  );
}

/** A personal access token for `userId` with the user's rights, for a day, minted by an administrator. */
export function mintUserToken(admin: Caller, userId: string): Promise<string> {
  return mintedToken(
    setup(admin, "POST", `/admin/users/${userId}/tokens`, { type: "pat", expires_in_days: 1 }),
    "minting a user's token",
  );
}

/** Deletes a user the run made; returns the status (202 when accepted). */
export async function deleteUser(admin: Caller, handle: string): Promise<number> {
  return (await setup(admin, "DELETE", `/admin/users/${handle}`)).status;
}

export async function addReader(owner: Caller, fullName: string, handle: string): Promise<void> {
  await expect(
    setup(owner, "PUT", `/repos/${fullName}/collaborators/${handle}`, { permission: "pull" }),
    200,
    `adding ${handle} as a collaborator`,
  );
}

/**
 * Watchers an event tells at once (`WATCH_POLICY.pushed` in
 * `apps/api/src/do/repo/watching.ts`); the rest hear once a window, in digests.
 */
export const WATCHERS_TOLD_AT_ONCE = 100;

export async function watch(caller: Caller, fullName: string): Promise<void> {
  await expect(
    setup(caller, "PUT", `/repos/${fullName}/subscription`, { subscribed: true }),
    200,
    "watching the repository",
  );
}

/**
 * Cancels a run, a setup call (a 429 waited out). Throws unless the cancel
 * is accepted (2xx) or the run already completed (409).
 */
export async function cancelRun(caller: Caller, fullName: string, runId: string): Promise<void> {
  const res = await setup(caller, "POST", `/repos/${fullName}/actions/runs/${runId}/cancel`);
  if ((res.status < 200 || res.status >= 300) && res.status !== 409)
    throw refused(res, "cancelling the run");
}
