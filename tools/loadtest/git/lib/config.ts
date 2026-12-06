import { checkOrigin } from "../../api/origin.js";

export interface Target {
  /** The API Worker's origin, without a trailing slash. */
  readonly origin: string;
  readonly token: string;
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

/** FYRDEN_LOADTEST_ORIGIN (see `checkOrigin`) and FYRDEN_LOADTEST_TOKEN. Errors never show a value. */
export function target(env: Env): Target {
  const origin = env.FYRDEN_LOADTEST_ORIGIN;
  const token = env.FYRDEN_LOADTEST_TOKEN;
  if (!origin) throw new Error("FYRDEN_LOADTEST_ORIGIN is not set");
  if (!token) throw new Error("FYRDEN_LOADTEST_TOKEN is not set");
  return {
    origin: checkOrigin(origin, env.FYRDEN_LOADTEST_ALLOW_REMOTE === "1"),
    token,
  };
}
