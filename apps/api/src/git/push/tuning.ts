/**
 * Push limits and timings. Each can be overridden with an optional Worker
 * variable of the same name (operators and tests); the defaults apply when
 * it is absent or not a positive integer.
 */
export interface PushTuning {
  /**
   * Largest request body the Worker accepts. Cloudflare itself refuses a
   * body above 104,857,600 bytes (100 MiB) on Free and Pro before the Worker
   * runs (measured on Workers Free, 2026-10-10); the Worker's own check
   * covers smaller configured limits and bodies whose length it learns only
   * while reading.
   */
  readonly maxBodyBytes: number;
  /**
   * Largest inflated size of a gzip request body (JGit compresses every
   * push). The Worker inflates it and stores it in parts, which costs CPU
   * per byte, and its length is unknown until the end: the limit bounds
   * both that CPU (not measured) and what a small request can inflate to.
   * The effective limit is the smaller of this and `maxBodyBytes`. Proposed
   * 32 MiB. A larger push goes uncompressed (as git sends it) or in parts
   * (`fyrden push --chunked`).
   */
  readonly maxGzipBodyBytes: number;
  /**
   * Wall time the Durable Object spends indexing inside one request before
   * it hands the rest to its alarm. Proposed 10 s: a Durable Object request
   * or alarm gets 30 s of CPU (measured on Workers Free, 2026-10-10).
   */
  readonly indexBudgetMs: number;
  /**
   * How soon the Worker first asks the Durable Object whether indexing is
   * done. Proposed 1 s; the wait doubles after each answer up to
   * `maxPollMs`. Each call counts against the Worker's budget of calls to
   * internal services (1,000 per invocation on Free, measured 2026-10-10)
   * and costs a little CPU, so a long wait must not poll at a fixed pace.
   */
  readonly pollMs: number;
  /** Longest wait between two calls. Proposed 5 s. */
  readonly maxPollMs: number;
  /** Longest the Worker waits for indexing before it gives up. Proposed 15 min. */
  readonly maxWaitMs: number;
}

/**
 * Most bytes of push bodies one isolate buffers at a time, over all its
 * requests. Only bodies whose length is unknown are buffered, at most 5 MiB
 * each; the first 64 KiB of each are not counted. Proposed 24 MiB: four
 * pushes of a full part each with room to spare. With the 96 MiB all
 * Durable Objects of an isolate budget together (`DO_MEMORY`), that is
 * 120 MiB (126 MB) of an isolate's 128 MB
 * (https://developers.cloudflare.com/workers/platform/limits/#memory,
 * verified 2026-12-16), should requests and objects share one.
 */
export const PUSH_BODY_MEMORY_BYTES = 24 * 1024 * 1024;

/**
 * How long a buffered body may make no progress (no chunk read, no part
 * stored) before its blocks can be dropped to make room for another push.
 * Proposed 2 min: an invocation whose client is gone runs at most 30 s more,
 * with `waitUntil`
 * (https://developers.cloudflare.com/workers/platform/limits/#duration,
 * verified 2026-12-16), so one silent four times as long is almost
 * certainly dead. One that is only stalled is refused when it goes on.
 */
export const PUSH_BODY_IDLE_MS = 2 * 60 * 1000;

export const PUSH_TUNING_DEFAULTS: PushTuning = Object.freeze({
  maxBodyBytes: 104_857_600,
  maxGzipBodyBytes: 33_554_432,
  indexBudgetMs: 10_000,
  pollMs: 1_000,
  maxPollMs: 5_000,
  maxWaitMs: 15 * 60 * 1000,
});

const VARIABLES: Record<keyof PushTuning, string> = {
  maxBodyBytes: "GIT_PUSH_MAX_BODY_BYTES",
  maxGzipBodyBytes: "GIT_PUSH_MAX_GZIP_BODY_BYTES",
  indexBudgetMs: "GIT_PUSH_INDEX_BUDGET_MS",
  pollMs: "GIT_PUSH_POLL_MS",
  maxPollMs: "GIT_PUSH_MAX_POLL_MS",
  maxWaitMs: "GIT_PUSH_MAX_WAIT_MS",
};

export function pushTuning(env: object): PushTuning {
  const vars = env as Partial<Record<string, unknown>>;
  const out: Record<string, number> = { ...PUSH_TUNING_DEFAULTS };
  for (const [key, name] of Object.entries(VARIABLES)) {
    const raw = vars[name];
    const value = typeof raw === "string" || typeof raw === "number" ? Number(raw) : Number.NaN;
    if (Number.isSafeInteger(value) && value >= 0) out[key] = value;
  }
  return out as unknown as PushTuning;
}
