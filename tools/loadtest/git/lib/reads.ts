import type { Caller } from "./config.ts";
import { call, json } from "./forge.ts";
import { summarize } from "./stats.ts";

/**
 * Measured GETs of one kind: the latency of each 200 (so fast 429s cannot
 * pull the percentiles down), 429s counted apart from failures, and the
 * first few failures' statuses.
 */
export class Reads {
  readonly ms: number[] = [];
  failed = 0;
  rateLimited = 0;
  readonly errors: string[] = [];

  /** The answer's JSON on a 200; undefined otherwise, counted. */
  async get<T>(caller: Caller, path: string): Promise<T | undefined> {
    let status: number;
    try {
      const res = await call(caller, "GET", path);
      if (res.status === 200) {
        this.ms.push(res.ms);
        return json<T>(res);
      }
      status = res.status;
    } catch (error) {
      this.#fail(`GET ${path.split("?")[0]}: ${(error as Error).message}`);
      return undefined;
    }
    if (status === 429) this.rateLimited++;
    else this.#fail(`GET ${path.split("?")[0]}: HTTP ${status}`);
    return undefined;
  }

  values(prefix: string): Record<string, number> {
    const s = summarize(this.ms);
    return {
      [`${prefix}.count`]: s.count + this.failed + this.rateLimited,
      [`${prefix}.p50_ms`]: s.p50,
      [`${prefix}.p95_ms`]: s.p95,
      [`${prefix}.max_ms`]: s.max,
      [`${prefix}.failed`]: this.failed,
      [`${prefix}.rate_limited`]: this.rateLimited,
    };
  }

  #fail(message: string): void {
    this.failed++;
    if (this.errors.length < 3) this.errors.push(message);
  }
}
