import type { RouterContextProvider } from "react-router";
import { apiFetch } from "./api.server.js";
import { logServerError } from "./log-error.server.js";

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

export interface KeyedFailure {
  readonly ok: false;
  /** The API's answer, `null` when there was none or it could not be read. */
  readonly problem: unknown;
  readonly key: string;
  readonly retryWithKey: boolean;
  /**
   * No answer arrived, or a success arrived that could not be read: the write may have
   * been made. Resubmitting with `key` replays the API's first answer: for a secret, a 409
   * naming what was made.
   */
  readonly outcomeUnknown: boolean;
}

export type KeyedOutcome<T> = { readonly ok: true; readonly value: T } | KeyedFailure;

/**
 * A write sent with the `Idempotency-Key` its form carries (`op_key`, made when the page was
 * drawn), so a resubmitted form replays the first answer instead of writing twice; for a
 * secret the API then refuses (409 `secret_already_disclosed`) rather than make another.
 * `accept` takes a success's status and parsed body to the value the caller uses, or
 * `undefined` when it is not one.
 */
export async function keyedCall<T>(
  context: Readonly<RouterContextProvider>,
  request: Request,
  form: FormData,
  method: string,
  path: string,
  body: unknown,
  accept: (status: number, answer: unknown) => T | undefined,
): Promise<KeyedOutcome<T>> {
  const given = String(form.get("op_key") ?? "");
  const key = UUID.test(given) ? given : crypto.randomUUID();
  const unknown: KeyedFailure = {
    ok: false,
    problem: null,
    key,
    retryWithKey: true,
    outcomeUnknown: true,
  };
  let status: number;
  let answer: unknown;
  try {
    const res = await apiFetch(
      context,
      request,
      method,
      path,
      body === undefined ? undefined : JSON.stringify(body),
      key,
    );
    status = res.status;
    answer = parsed(await res.text());
  } catch (error) {
    logServerError(error, request);
    return unknown;
  }
  if (status >= 200 && status < 300) {
    const value = accept(status, answer);
    return value === undefined ? unknown : { ok: true, value };
  }
  const code = (answer as { code?: unknown } | null)?.code;
  return {
    ok: false,
    problem: answer,
    key,
    retryWithKey: status >= 500 || (typeof code === "string" && KEEPS_KEY.has(code)),
    outcomeUnknown: false,
  };
}

function parsed(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}
