import type { RouterContextProvider } from "react-router";
import { type ApiResult, apiFetch } from "./api.server.js";

/**
 * Refusals after which the form must keep sending the same key: the first request is
 * running, may have run, or ran and showed its secret. A fresh key would write again, as
 * it would after any 5xx, which may come after the write committed.
 */
const KEEPS_KEY = new Set([
  "idempotency_key_in_use",
  "idempotent_outcome_unknown",
  "secret_already_disclosed",
]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A write sent with the `Idempotency-Key` its form carries (`op_key`, made when the page was
 * drawn), so a resubmitted form replays the first answer instead of writing twice; for a
 * secret the API then refuses (409 `secret_already_disclosed`) rather than make another.
 */
export async function keyedCall<T>(
  context: Readonly<RouterContextProvider>,
  request: Request,
  form: FormData,
  method: string,
  path: string,
  body?: unknown,
): Promise<ApiResult<T> & { key: string; retryWithKey: boolean }> {
  const given = String(form.get("op_key") ?? "");
  const key = UUID.test(given) ? given : crypto.randomUUID();
  const res = await apiFetch(
    context,
    request,
    method,
    path,
    body === undefined ? undefined : JSON.stringify(body),
    key,
  );
  const answer = (await jsonOrNull(res)) as T;
  const code = (answer as { code?: unknown } | null)?.code;
  return {
    status: res.status,
    body: answer,
    key,
    retryWithKey: res.status >= 500 || (typeof code === "string" && KEEPS_KEY.has(code)),
  };
}

async function jsonOrNull(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}
