import type { RouterContextProvider } from "react-router";
import { type ApiResult, apiFetch } from "./api.server.js";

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
): Promise<ApiResult<T>> {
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
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}
