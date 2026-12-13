import type { Caller } from "./config.ts";
import { type Answer, call, json } from "./forge.ts";
import { percentiles } from "./stats.ts";

/**
 * Measured GETs of one kind: the latency of each 200 whose JSON parses (so
 * fast 429s cannot pull the percentiles down), 429s counted apart from
 * failures, and the first few failures' messages. Without a sample there are
 * no percentiles.
 */
export class Reads {
  #requests = 0;
  readonly ms: number[] = [];
  failed = 0;
  rateLimited = 0;
  readonly errors: string[] = [];

  /** The answer's JSON on a 200; undefined otherwise, counted. */
  async get<T>(caller: Caller, path: string): Promise<T | undefined> {
    this.#requests++;
    const what = `GET ${path.split("?")[0]}`;
    let res: Answer;
    try {
      res = await call(caller, "GET", path);
    } catch (error) {
      this.fail(`${what}: ${(error as Error).message}`);
      return undefined;
    }
    if (res.status === 429) this.rateLimited++;
    else if (res.status !== 200) this.fail(`${what}: HTTP ${res.status}`);
    else {
      let parsed: T;
      try {
        parsed = json<T>(res);
      } catch {
        this.fail(`${what}: HTTP 200 with a body that is not JSON`);
        return undefined;
      }
      this.ms.push(res.ms);
      return parsed;
    }
    return undefined;
  }

  values(prefix: string): Record<string, number> {
    return {
      [`${prefix}.count`]: this.#requests,
      ...percentiles(prefix, this.ms),
      [`${prefix}.failed`]: this.failed,
      [`${prefix}.rate_limited`]: this.rateLimited,
    };
  }

  fail(message: string): void {
    this.failed++;
    if (this.errors.length < 3) this.errors.push(message);
  }
}
