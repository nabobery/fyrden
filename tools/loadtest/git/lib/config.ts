import { redactCredentials } from "../../../ci/src/push-load.ts";
import { checkOrigin } from "../../api/origin.js";
import { tokenList } from "../../api/tokens.js";

export interface Caller {
  /** The API Worker's origin, without a trailing slash. */
  readonly origin: string;
  readonly token: string;
}

export interface Target extends Caller {
  /** Every token of the run; `token` is the first. */
  readonly tokens: readonly string[];
}

type Env = Readonly<Record<string, string | undefined>>;

const MAX_COUNT = 1_000_000;

/** A whole number from 1 to 1,000,000 in `env[name]`, or `fallback` when unset or empty. */
export function count(env: Env, name: string, fallback: number): number {
  const text = env[name];
  if (text === undefined || text === "") return fallback;
  const value = /^[1-9][0-9]*$/.test(text) ? Number(text) : Number.NaN;
  if (!(value <= MAX_COUNT))
    throw new Error(`${name} must be a whole number from 1 to ${MAX_COUNT}`);
  return value;
}

/**
 * FYRDEN_LOADTEST_ORIGIN (see `checkOrigin`) and the run's tokens (see
 * `tokenList`). Errors never show a value.
 */
export function target(env: Env): Target {
  const origin = env.FYRDEN_LOADTEST_ORIGIN;
  if (!origin) throw new Error("FYRDEN_LOADTEST_ORIGIN is not set");
  const tokens = tokenList(env);
  return {
    origin: checkOrigin(origin, env.FYRDEN_LOADTEST_ALLOW_REMOTE === "1"),
    token: tokens[0] as string,
    tokens,
  };
}

/** `text` without any of `tokens` in a form git, curl or a header could print it. */
export function redactTokens(text: string, tokens: Iterable<string>): string {
  let redacted = text;
  for (const token of tokens) redacted = redactCredentials(redacted, token);
  return redacted;
}

export function redactedMessage(error: unknown, tokens: Iterable<string>): string {
  return redactTokens(error instanceof Error ? error.message : String(error), tokens);
}
