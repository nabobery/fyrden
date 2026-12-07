import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createApp } from "../../src/app.js";
import type { RepoDO } from "../../src/do/RepoDO.js";
import type { SessionHolder } from "../../src/git/chunked/session.js";
import { ORIGIN } from "./git-http.js";

/** The repository object's upload-session methods whose second argument names the caller. */
const SESSION_METHODS = new Set([
  "chunkedPartTarget",
  "recordChunkedPart",
  "releaseChunkedPart",
  "chunkedView",
  "abortChunked",
  "completeChunked",
  "releaseAssetPartTarget",
  "releaseAssetUpload",
  "abortReleaseAsset",
]);

/**
 * The caller as a Worker of the release before sends it: the principal id
 * alone, which the object still reads during a deploy.
 */
export function priorWorkerCaller(principal: string): SessionHolder {
  return principal as unknown as SessionHolder;
}

/** `completeChunked` as a Worker of the release before calls it: without the grant. */
export function completeFromPriorWorker(
  stub: DurableObjectStub<RepoDO>,
  uploadId: string,
  principal: string,
  tokenId: string,
  budgetMs: number,
): Promise<{ ok: boolean; code?: string }> {
  const prior = stub as unknown as {
    completeChunked(
      uploadId: string,
      principal: string,
      tokenId: string,
      budgetMs: number,
    ): Promise<{ ok: boolean; code?: string }>;
  };
  return prior.completeChunked(uploadId, principal, tokenId, budgetMs);
}

export interface SessionCall {
  readonly method: string;
  readonly caller: unknown;
  readonly argsAfterCaller: readonly unknown[];
  answer?: unknown;
}

/** `env` whose repository stubs record each upload-session call: its caller, other arguments and answer. */
export function recordingSessionCalls(): { env: Env; calls: SessionCall[] } {
  const calls: SessionCall[] = [];
  const stubs = new Proxy(env.REPO, {
    get(target, prop) {
      if (prop !== "getByName") {
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return (name: string) => {
        const real = target.getByName(name);
        return new Proxy(real, {
          get(stub, method) {
            const value = Reflect.get(stub, method);
            if (typeof method !== "string" || !SESSION_METHODS.has(method)) return value;
            return async (uploadId: string, caller: unknown, ...rest: unknown[]) => {
              const call: SessionCall = { method, caller, argsAfterCaller: rest };
              calls.push(call);
              call.answer = await (value as (...args: unknown[]) => unknown)(
                uploadId,
                caller,
                ...rest,
              );
              return call.answer;
            };
          },
        });
      };
    },
  });
  return {
    env: new Proxy(env, {
      get: (target, prop) => (prop === "REPO" ? stubs : Reflect.get(target, prop)),
    }),
    calls,
  };
}

/**
 * A request to the app with `base` for its bindings: its status and JSON
 * body. Bytes go as they are (a part); anything else as a JSON write.
 */
export async function fetchWith(
  base: Env,
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; body: { code?: string; state?: string } }> {
  const ctx = createExecutionContext();
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  let sent: BodyInit | undefined;
  if (body instanceof Uint8Array) {
    sent = body;
    headers["Content-Length"] = String(body.length);
  } else if (method !== "GET") {
    headers["Content-Type"] = "application/json";
    headers["Idempotency-Key"] = crypto.randomUUID();
    if (body !== undefined) sent = JSON.stringify(body);
  }
  const response = await createApp().fetch(
    new Request(`${ORIGIN}${path}`, { method, headers, ...(sent !== undefined && { body: sent }) }),
    base,
    ctx,
  );
  const text = await response.text();
  await waitOnExecutionContext(ctx);
  return { status: response.status, body: JSON.parse(text) };
}
