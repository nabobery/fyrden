import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LogReader,
  lineWaitWords,
  MAX_FROM,
  type PageAnswer,
  READS_PER_MINUTE,
  readRanges,
} from "../app/lib/log-reader.js";
import { LogStore } from "../app/lib/log-store.js";

function harness() {
  const store = new LogStore();
  const asked: string[] = [];
  const answers: ((a: PageAnswer) => void)[] = [];
  let now = 0;
  const reader = new LogReader({
    store,
    fetchPage: (query) => {
      asked.push(query);
      return new Promise((done) => answers.push(done));
    },
    now: () => now,
  });
  return {
    store,
    asked,
    reader,
    answer: (a: PageAnswer) => (answers.shift() as (a: PageAnswer) => void)(a),
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const page = (
  rows: unknown[],
  end: number,
  next: string | null,
  state = "streaming",
): PageAnswer => ({
  status: 200,
  body: { rows, state, end, next_cursor: next },
  retryAfter: null,
});

describe("LogReader", () => {
  it("reads the first missing row in view, one request at a time", async () => {
    const h = harness();
    const first = h.reader.want(0, 50);
    expect(h.asked).toEqual(["from=0&max_bytes=262144"]);
    h.reader.want(0, 50);
    expect(h.asked).toHaveLength(1);
    h.answer(page([{ i: 0, t: 1, c: "a" }], 100, "n1"));
    await first;
    expect(h.store.length).toBe(100);
    h.reader.want(0, 50);
    expect(h.asked.at(-1)).toBe("from=1&max_bytes=262144");
  });

  it("goes on with a split row by its cursor, not from its start", async () => {
    const h = harness();
    const read = h.reader.want(0, 5);
    h.answer(page([{ i: 0, t: 1, c: "ab", o: 0, end: false }], 3, "inside-0"));
    await read;
    h.reader.want(0, 5);
    expect(h.asked.at(-1)).toBe("cursor=inside-0&max_bytes=262144");
  });

  it("reads at most its share a minute", async () => {
    const h = harness();
    for (let k = 0; k < READS_PER_MINUTE + 3; k++) {
      const read = h.reader.want(k, k + 1);
      if (h.asked.length > k) {
        h.answer(page([{ i: k, t: 1, c: "x" }], 1_000, "n"));
        await read;
      }
    }
    expect(h.asked).toHaveLength(READS_PER_MINUTE);
    expect(h.reader.waitMs()).toBeGreaterThan(0);
    h.advance(60_001);
    void h.reader.want(500, 501);
    expect(h.asked).toHaveLength(READS_PER_MINUTE + 1);
  });

  it("names a refusal and reads no more until asked again", async () => {
    const h = harness();
    const read = h.reader.want(0, 5);
    h.answer({ status: 429, body: { code: "log_reads_spent", retry_at: 99 }, retryAfter: "60" });
    await read;
    expect(h.reader.refusal).toEqual({ status: 429, code: "log_reads_spent", retryAt: 99 });
    void h.reader.want(0, 5);
    expect(h.asked).toHaveLength(1);
    h.reader.clearRefusal();
    void h.reader.want(0, 5);
    expect(h.asked).toHaveLength(2);
  });

  it("waits out a busy log a bounded number of times", async () => {
    const h = harness();
    for (let k = 0; k < 6; k++) {
      const read = h.reader.want(0, 5);
      h.answer({ status: 503, body: { code: "log_busy" }, retryAfter: "1" });
      await read;
      h.advance(1_000);
    }
    expect(h.reader.refusal?.code).toBe("log_busy");
    expect(h.reader.retryAfterMs()).toBeNull();
  });

  it("waits out a rate limit a bounded number of times, then leaves it to the viewer", async () => {
    const h = harness();
    let read = h.reader.tail(200);
    for (let k = 0; k < 6; k++) {
      h.answer({ status: 429, body: { code: "rate_limited" }, retryAfter: "1" });
      await read;
      expect(h.reader.retryAfterMs()).toBe(k < 5 ? 60_000 : null);
      h.advance(60_000);
      read = h.reader.retry() as Promise<void>;
    }
    expect(read).toBeUndefined();
    expect(h.asked).toHaveLength(6);
  });

  it("starts at the tail, and follows the log from its last cursor", async () => {
    const h = harness();
    const read = h.reader.tail(200);
    expect(h.asked).toEqual(["tail=200&max_bytes=262144"]);
    h.answer(page([{ i: 9, t: 1, c: "x" }], 10, "after-9"));
    await read;
    const more = h.reader.more();
    expect(h.asked.at(-1)).toBe("cursor=after-9&max_bytes=262144");
    h.answer(page([], 10, null, "complete"));
    await more;
    expect(h.store.closed).toBe(true);
    expect(h.reader.more()).toBeNull();
  });

  it("never asks for rows at or past a terminal end's durable rows", async () => {
    const h = harness();
    const first = h.reader.want(0, 10);
    h.answer(
      page(
        [0, 1, 2, 3, 4].map((i) => ({ i, t: 1, c: "x" })),
        5,
        "after-4",
      ),
    );
    await first;
    h.store.applyLive([{ i: 5, t: 1, c: "half", o: 0, end: false }]);
    h.store.dropUnfinishedFrom(5);
    h.store.applyTerminal(5, "complete");
    expect(h.reader.want(0, 10)).toBeUndefined();
    expect(h.asked).toHaveLength(1);
  });

  it("never asks for a row shown live but not stored, once the log ended", async () => {
    const h = harness();
    const first = h.reader.want(0, 10);
    h.answer(
      page(
        [0, 1, 2, 3, 4].map((i) => ({ i, t: 1, c: "x" })),
        5,
        "after-4",
      ),
    );
    await first;
    h.store.applyLive([
      { i: 5, t: 1, c: "live" },
      { i: 7, t: 1, c: "live" },
    ]);
    h.store.applyTerminal(5, "incomplete");
    expect(h.reader.want(0, 10)).toBeUndefined();
    expect(h.asked).toHaveLength(1);
  });

  it("reads only the ranges in view, never the rows between them", async () => {
    const h = harness();
    const first = h.reader.want(0, 1);
    h.answer(page([{ i: 0, t: 1, c: "x" }], 100_000, "n"));
    await first;
    h.store.applyLive(Array.from({ length: 10 }, (_, k) => ({ i: k, t: 1, c: "x" })));
    void h.reader.wantRanges([
      [0, 10],
      [99_990, 100_000],
    ]);
    expect(h.asked.at(-1)).toBe("from=99990&max_bytes=262144");
  });

  it("drops a refused read of rows the closed log never stored", async () => {
    const h = harness();
    const first = h.reader.want(0, 1);
    h.answer(page([{ i: 0, t: 1, c: "x" }], 1, "after-0"));
    await first;
    h.store.applyLive([{ i: 6, t: 1, c: "live" }]);
    const past = h.reader.want(5, 6);
    expect(h.asked.at(-1)).toBe("from=5&max_bytes=262144");
    h.answer({ status: 503, body: { code: "log_busy" }, retryAfter: "1" });
    await past;
    h.store.applyTerminal(3, "incomplete");
    h.advance(1_000);
    expect(h.reader.retry()).toBeUndefined();
    expect(h.reader.refusal).toBeNull();
    expect(h.asked).toHaveLength(2);
    void h.reader.want(0, 7);
    expect(h.asked.at(-1)).toBe("from=1&max_bytes=262144");
  });

  it("drops a refused read of rows the closed log never stored when the next read is asked", async () => {
    const h = harness();
    const first = h.reader.want(0, 1);
    h.answer(page([{ i: 0, t: 1, c: "x" }], 1, "after-0"));
    await first;
    h.store.applyLive([{ i: 6, t: 1, c: "live" }]);
    const past = h.reader.want(5, 6);
    expect(h.asked.at(-1)).toBe("from=5&max_bytes=262144");
    h.answer({ status: 503, body: { code: "log_busy" }, retryAfter: "1" });
    await past;
    h.store.applyTerminal(3, "incomplete");
    h.advance(1_000);
    void h.reader.want(0, 7);
    expect(h.asked).toEqual([
      "from=0&max_bytes=262144",
      "from=5&max_bytes=262144",
      "from=1&max_bytes=262144",
    ]);
    expect(h.reader.refusal).toBeNull();
  });

  it("asks a line past the API's largest index as that index", () => {
    const h = harness();
    void h.reader.want(9_999_999_998, 9_999_999_999);
    expect(h.asked).toEqual([`from=${MAX_FROM}&max_bytes=262144`]);
  });

  it("retries a refused first read by itself when it is due, without a window", async () => {
    const h = harness();
    const read = h.reader.tail(200);
    h.answer({ status: 503, body: { code: "log_busy" }, retryAfter: "2" });
    await read;
    expect(h.reader.answered).toBe(false);
    expect(h.reader.retryAfterMs()).toBe(2_000);
    expect(h.reader.retry()).toBeUndefined();
    h.advance(2_000);
    const again = h.reader.retry();
    expect(h.asked).toEqual(["tail=200&max_bytes=262144", "tail=200&max_bytes=262144"]);
    h.answer(page([{ i: 9, t: 1, c: "x" }], 10, "after-9"));
    await again;
    expect(h.reader.answered).toBe(true);
    expect(h.reader.refusal).toBeNull();
    expect(h.reader.retry()).toBeUndefined();
  });

  it("asks a refused read again when the viewer tries again", async () => {
    const h = harness();
    const read = h.reader.want(0, 5);
    h.answer({ status: 503, body: { code: "log_unreadable" }, retryAfter: null });
    await read;
    expect(h.reader.retryAfterMs()).toBeNull();
    expect(h.reader.retry()).toBeUndefined();
    h.reader.clearRefusal();
    void h.reader.retry();
    expect(h.asked).toEqual(["from=0&max_bytes=262144", "from=0&max_bytes=262144"]);
  });

  it("keeps a refused read to retry while the minute's share is spent", async () => {
    const h = harness();
    for (let k = 0; k < READS_PER_MINUTE - 1; k++) {
      const read = h.reader.want(k, k + 1);
      h.answer(page([{ i: k, t: 1, c: "x" }], 1_000, "n"));
      await read;
    }
    const busy = h.reader.want(500, 501);
    h.answer({ status: 503, body: { code: "log_busy" }, retryAfter: "1" });
    await busy;
    h.advance(1_000);
    expect(h.reader.retry()).toBeUndefined();
    expect(h.reader.refusal?.code).toBe("log_busy");
    expect(h.reader.retryAfterMs()).toBeGreaterThan(50_000);
    h.advance(60_000);
    expect(h.reader.retry()).toBeDefined();
  });

  it("keeps a refusal shown when Try again meets a spent share, and retries when it is due", async () => {
    const h = harness();
    for (let k = 0; k < READS_PER_MINUTE - 1; k++) {
      const read = h.reader.want(k, k + 1);
      h.answer(page([{ i: k, t: 1, c: "x" }], 1_000, "n"));
      await read;
    }
    const refused = h.reader.want(500, 501);
    h.answer({ status: 503, body: { code: "log_unreadable" }, retryAfter: null });
    await refused;
    expect(h.reader.tryAgain()).toBeUndefined();
    expect(h.reader.refusal?.code).toBe("log_unreadable");
    expect(h.reader.retryAfterMs()).toBeGreaterThan(50_000);
    h.advance(60_000);
    expect(h.reader.retry()).toBeDefined();
    expect(h.asked.at(-1)).toBe("from=500&max_bytes=262144");
  });

  it("asks a refused read again before an unrelated one", async () => {
    const h = harness();
    const first = h.reader.want(0, 1);
    h.answer(page([{ i: 0, t: 1, c: "x" }], 1, "c0"));
    await first;
    const more = h.reader.more();
    h.answer({ status: 503, body: { code: "log_busy" }, retryAfter: "1" });
    await more;
    h.advance(1_000);
    const other = h.reader.tail(10);
    expect(h.asked.at(-1)).toBe("cursor=c0&max_bytes=262144");
    h.answer(page([{ i: 1, t: 1, c: "y" }], 1_000, "c1"));
    await other;
    expect(h.reader.refusal).toBeNull();
    expect(h.reader.retry()).toBeUndefined();
  });

  it("moves Load new rows on after a page that does not reach the end", async () => {
    const h = harness();
    const first = h.reader.want(0, 1);
    h.answer(page([{ i: 0, t: 1, c: "x" }], 1, "c0"));
    await first;
    const one = h.reader.more();
    expect(h.asked.at(-1)).toBe("cursor=c0&max_bytes=262144");
    h.answer(page([{ i: 1, t: 1, c: "y" }], 10, "c1"));
    await one;
    void h.reader.more();
    expect(h.asked.at(-1)).toBe("cursor=c1&max_bytes=262144");
  });

  it("keeps a refused read's forward cursor when the same query is asked again", async () => {
    const h = harness();
    const first = h.reader.want(0, 1);
    h.answer(page([{ i: 0, t: 1, c: "x" }], 1, "c0"));
    await first;
    const split = h.reader.more();
    h.answer(page([{ i: 1, t: 1, c: "ab", o: 0, end: false }], 10, "c1"));
    await split;
    const refused = h.reader.more();
    expect(h.asked.at(-1)).toBe("cursor=c1&max_bytes=262144");
    h.answer({ status: 503, body: { code: "log_busy" }, retryAfter: "1" });
    await refused;
    h.advance(1_000);
    const again = h.reader.want(0, 5);
    expect(h.asked.at(-1)).toBe("cursor=c1&max_bytes=262144");
    h.answer(page([{ i: 1, t: null, c: "cd", o: 2, end: true }], 10, "c2"));
    await again;
    void h.reader.more();
    expect(h.asked.at(-1)).toBe("cursor=c2&max_bytes=262144");
  });
});

describe("LogReader's split rows", () => {
  it("never sends a continuation saved for a shorter prefix", async () => {
    const h = harness();
    const first = h.reader.want(0, 5);
    h.answer(page([{ i: 0, t: 1, c: "ab", o: 0, end: false }], 3, "inside-0"));
    await first;
    h.store.applyLive([{ i: 0, t: null, c: "cd", o: 2, end: false }]);
    void h.reader.want(0, 5);
    expect(h.asked.at(-1)).toBe("from=1&max_bytes=262144");
  });

  it("reads a split row again from its start when the server refuses its cursor", async () => {
    const h = harness();
    const first = h.reader.want(0, 1);
    h.answer(page([{ i: 0, t: 1, c: "ab", o: 0, end: false }], 1, "inside-0"));
    await first;
    const on = h.reader.want(0, 1);
    expect(h.asked.at(-1)).toBe("cursor=inside-0&max_bytes=262144");
    h.answer({ status: 422, body: { code: "invalid_cursor" }, retryAfter: null });
    await on;
    const again = h.reader.want(0, 1);
    expect(h.asked.at(-1)).toBe("from=0&max_bytes=262144");
    h.answer(page([{ i: 0, t: 1, c: "abcd" }], 1, null, "complete"));
    await again;
    expect(h.store.row(0)).toMatchObject({ kind: "whole", c: "abcd" });
  });

  it("keeps a split row shown while its restart is refused, then takes the restart's prefix and cursor", async () => {
    const h = harness();
    const first = h.reader.want(0, 1);
    h.answer(page([{ i: 0, t: 1, c: "ab", o: 0, end: false }], 1, "inside-0"));
    await first;
    const on = h.reader.want(0, 1);
    h.answer({ status: 422, body: { code: "invalid_cursor" }, retryAfter: null });
    await on;
    const restart = h.reader.want(0, 1);
    expect(h.asked.at(-1)).toBe("from=0&max_bytes=262144");
    expect(h.store.row(0)).toMatchObject({ kind: "prefix", c: "ab" });
    h.answer({ status: 503, body: { code: "log_busy" }, retryAfter: "1" });
    await restart;
    expect(h.store.row(0)).toMatchObject({ kind: "prefix", c: "ab" });
    h.advance(1_000);
    const again = h.reader.retry();
    expect(h.asked.at(-1)).toBe("from=0&max_bytes=262144");
    h.answer(page([{ i: 0, t: 1, c: "a", o: 0, end: false }], 1, "inside-0-again"));
    await again;
    expect(h.store.row(0)).toMatchObject({ kind: "prefix", c: "a", next: 1 });
    void h.reader.want(0, 1);
    expect(h.asked.at(-1)).toBe("cursor=inside-0-again&max_bytes=262144");
  });

  it("keeps a Load new rows press the minute's share blocked, for the next read", async () => {
    const h = harness();
    const first = h.reader.want(0, 1);
    h.answer(page([{ i: 0, t: 1, c: "x" }], 1, "c0"));
    await first;
    for (let k = 1; k < READS_PER_MINUTE; k++) {
      const read = h.reader.tail(1);
      h.answer(page([{ i: 0, t: 1, c: "x" }], 1_000, "n"));
      await read;
    }
    expect(h.reader.more()).toBeNull();
    expect(h.reader.moreWaiting).toBe(true);
    h.advance(60_000);
    void h.reader.wantRanges([]);
    expect(h.asked.at(-1)).toBe("cursor=c0&max_bytes=262144");
    expect(h.reader.moreWaiting).toBe(false);
  });
});

describe("LogReader's refused continuations", () => {
  it("drops a refused continuation once its row grew, and reads the row from its start", async () => {
    const h = harness();
    const first = h.reader.want(0, 1);
    h.answer(page([{ i: 0, t: 1, c: "ab", o: 0, end: false }], 1, "inside-0"));
    await first;
    const on = h.reader.want(0, 1);
    h.answer({ status: 503, body: { code: "log_busy" }, retryAfter: "1" });
    await on;
    h.store.applyLive([{ i: 0, t: null, c: "cd", o: 2, end: false }]);
    h.store.applyTerminal(1, "complete");
    h.advance(1_000);
    const again = h.reader.want(0, 1);
    expect(h.asked.at(-1)).toBe("from=0&max_bytes=262144");
    h.answer(page([{ i: 0, t: 1, c: "abcdef" }], 1, null, "complete"));
    await again;
    expect(h.store.row(0)).toMatchObject({ kind: "whole", c: "abcdef" });
  });

  it("keeps a split row when another refused read is asked in place of its restart", async () => {
    const h = harness();
    const first = h.reader.want(0, 1);
    h.answer(page([{ i: 0, t: 1, c: "ab", o: 0, end: false }], 1, "inside-0"));
    await first;
    const refused = h.reader.tail(5);
    h.answer({ status: 503, body: { code: "log_busy" }, retryAfter: "1" });
    await refused;
    h.store.applyLive([{ i: 0, t: null, c: "cd", o: 2, end: false }]);
    h.store.applyTerminal(1, "complete");
    h.advance(1_000);
    void h.reader.want(0, 1);
    expect(h.asked.at(-1)).toBe("tail=5&max_bytes=262144");
    expect(h.store.row(0)).toMatchObject({ kind: "prefix", c: "abcd" });
  });
});

describe("LogReader's retried continuations", () => {
  it("reads an evicted row from its start instead of retrying its refused continuation", async () => {
    const h = harness();
    const first = h.reader.want(0, 1);
    h.answer(page([{ i: 0, t: 1, c: "ab", o: 0, end: false }], 1, "inside-0"));
    await first;
    const on = h.reader.want(0, 1);
    h.answer({ status: 503, body: { code: "log_busy" }, retryAfter: "1" });
    await on;
    h.store.forget(0);
    h.advance(1_000);
    void h.reader.retry();
    expect(h.asked.at(-1)).toBe("from=0&max_bytes=262144");
  });

  it("keeps a continuation through a second refusal, and drops it once the row grew", async () => {
    const h = harness();
    const first = h.reader.want(0, 1);
    h.answer(page([{ i: 0, t: 1, c: "ab", o: 0, end: false }], 1, "inside-0"));
    await first;
    const on = h.reader.want(0, 1);
    h.answer({ status: 503, body: { code: "log_unreadable" }, retryAfter: null });
    await on;
    const again = h.reader.tryAgain();
    expect(h.asked.at(-1)).toBe("cursor=inside-0&max_bytes=262144");
    h.answer({ status: 503, body: { code: "log_unreadable" }, retryAfter: null });
    await again;
    h.store.applyLive([{ i: 0, t: null, c: "cd", o: 2, end: false }]);
    h.store.applyTerminal(1, "complete");
    void h.reader.tryAgain();
    expect(h.asked.at(-1)).toBe("from=0&max_bytes=262144");
  });
});

describe("LogReader's dropped continuations", () => {
  it.each([
    ["completed", { i: 0, t: null, c: "cd", o: 2, end: true }],
    ["grown while the log is open", { i: 0, t: null, c: "cd", o: 2, end: false }],
  ])("leaves no refusal behind when its row was %s", async (_, live) => {
    const h = harness();
    const first = h.reader.want(0, 1);
    h.answer(page([{ i: 0, t: 1, c: "ab", o: 0, end: false }], 1, "inside-0"));
    await first;
    const on = h.reader.want(0, 1);
    h.answer({ status: 503, body: { code: "log_busy" }, retryAfter: "1" });
    await on;
    h.store.applyLive([live]);
    h.advance(1_000);
    expect(h.reader.retry()).toBeUndefined();
    expect(h.reader.refusal).toBeNull();
    expect(h.reader.retryAfterMs()).toBeNull();
  });
});

describe("LogReader's continuations past a dropped prefix", () => {
  it.each([
    ["its continuation", (reader: LogReader) => reader.want(0, 1)],
    ["Load new rows", (reader: LogReader) => reader.more() ?? undefined],
  ])("reads the row from its start when %s lands after its prefix went", async (_, ask) => {
    const h = harness();
    const first = h.reader.want(0, 1);
    h.answer(page([{ i: 0, t: 1, c: "ab", o: 0, end: false }], 1, "inside-0"));
    await first;
    const on = ask(h.reader);
    expect(h.asked.at(-1)).toBe("cursor=inside-0&max_bytes=262144");
    h.store.dropUnfinishedFrom(0);
    h.answer(page([{ i: 0, t: null, c: "cdef", o: 2, end: true }], 1, "after-0"));
    await on;
    expect(h.store.row(0)).toBeUndefined();
    const again = h.reader.want(0, 1);
    expect(h.asked.at(-1)).toBe("from=0&max_bytes=262144");
    h.answer(page([{ i: 0, t: 1, c: "abcdef" }], 1, "after-0"));
    await again;
    expect(h.store.row(0)).toMatchObject({ kind: "whole", c: "abcdef" });
  });

  it("keeps the end of a row a tail read starts inside", async () => {
    const h = harness();
    const read = h.reader.tail(1);
    h.answer(page([{ i: 0, t: null, c: "cdef", o: 2, end: true }], 1, "after-0"));
    await read;
    expect(h.store.row(0)).toMatchObject({ kind: "suffix", c: "cdef", o: 2 });
  });
});

describe("LogReader's waiting Load new rows press", () => {
  it("keeps the press while a refused read is asked again in its place", async () => {
    const h = harness();
    const refused = h.reader.tail(10);
    h.answer({ status: 503, body: { code: "log_busy" }, retryAfter: "1" });
    await refused;
    expect(h.reader.more()).toBeNull();
    expect(h.reader.moreWaiting).toBe(true);
    h.advance(1_000);
    const retried = h.reader.wantRanges([]);
    expect(h.asked.at(-1)).toBe("tail=10&max_bytes=262144");
    expect(h.reader.moreWaiting).toBe(true);
    h.answer(page([{ i: 9, t: 1, c: "x" }], 10, "c9"));
    await retried;
    void h.reader.wantRanges([]);
    expect(h.asked.at(-1)).toBe("cursor=c9&max_bytes=262144");
    expect(h.reader.moreWaiting).toBe(false);
  });
});

describe("readRanges", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const rows = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, k) => ({ i: from + k, t: 1, c: "x" }));

  it("reads on after a refused read is retried, the window unchanged", async () => {
    vi.useFakeTimers();
    const h = harness();
    const first = h.reader.want(0, 1);
    h.answer(page(rows(0, 1), 100, "n"));
    await first;
    const stop = readRanges(
      h.reader,
      () => [[10, 30]],
      () => {},
      150,
    );
    await vi.advanceTimersByTimeAsync(150);
    expect(h.asked.at(-1)).toBe("from=10&max_bytes=262144");
    h.answer({ status: 503, body: { code: "log_busy" }, retryAfter: "1" });
    await vi.advanceTimersByTimeAsync(0);
    h.advance(1_000);
    const retried = h.reader.retry();
    h.answer(page(rows(10, 20), 100, "n"));
    await retried;
    await vi.advanceTimersByTimeAsync(0);
    expect(h.asked.at(-1)).toBe("from=20&max_bytes=262144");
    stop();
  });

  it("reads on after another read in flight settles", async () => {
    vi.useFakeTimers();
    const h = harness();
    const first = h.reader.want(0, 1);
    h.answer(page(rows(0, 1), 100, "n"));
    await first;
    const other = h.reader.tail(5);
    const stop = readRanges(
      h.reader,
      () => [[10, 30]],
      () => {},
      150,
    );
    await vi.advanceTimersByTimeAsync(150);
    expect(h.asked).toHaveLength(2);
    h.answer(page(rows(95, 100), 100, "n"));
    await other;
    await vi.advanceTimersByTimeAsync(0);
    expect(h.asked.at(-1)).toBe("from=10&max_bytes=262144");
    stop();
  });
});

describe("lineWaitWords", () => {
  it("says a line is loading before the first page answers", () => {
    const h = harness();
    void h.reader.want(0, 1);
    expect(lineWaitWords(h.reader, h.store, 97_999)).toBe("Loading line 98000.");
    expect(lineWaitWords(h.reader, h.store, null)).toBeNull();
  });

  it("says a line waits for the minute's share, then that it loads, then nothing once it is in", async () => {
    const h = harness();
    for (let k = 0; k < READS_PER_MINUTE; k++) {
      const read = h.reader.want(k, k + 1);
      h.answer(page([{ i: k, t: 1, c: "x" }], 100_000, "n"));
      await read;
    }
    expect(h.reader.want(97_999, 98_000)).toBeUndefined();
    expect(lineWaitWords(h.reader, h.store, 97_999)).toBe(
      "Line 98000 loads once the viewer may read again.",
    );
    h.advance(60_001);
    expect(lineWaitWords(h.reader, h.store, 97_999)).toBe("Loading line 98000.");
    const read = h.reader.want(97_999, 98_000);
    expect(h.asked.at(-1)).toBe("from=97999&max_bytes=262144");
    h.answer(page([{ i: 97_999, t: 1, c: "there" }], 100_000, "n"));
    await read;
    expect(lineWaitWords(h.reader, h.store, 97_999)).toBeNull();
  });

  it("says a line is loading, not waiting, when its own read is the last the minute allows", async () => {
    const h = harness();
    for (let k = 0; k < READS_PER_MINUTE - 1; k++) {
      const read = h.reader.want(k, k + 1);
      h.answer(page([{ i: k, t: 1, c: "x" }], 100_000, "n"));
      await read;
    }
    expect(h.reader.want(97_999, 98_000)).toBeDefined();
    expect(h.reader.waitMs()).toBeGreaterThan(0);
    expect(h.reader.readingFrom).toBe(97_999);
    expect(lineWaitWords(h.reader, h.store, 97_999)).toBe("Loading line 98000.");
    expect(lineWaitWords(h.reader, h.store, 50_000)).toBe(
      "Line 50001 loads once the viewer may read again.",
    );
  });

  it("says a line waits while a busy log is waited out", async () => {
    const h = harness();
    const read = h.reader.want(0, 1);
    h.answer({ status: 503, body: { code: "log_busy" }, retryAfter: "5" });
    await read;
    expect(lineWaitWords(h.reader, h.store, 9)).toBe(
      "Line 10 loads once the viewer may read again.",
    );
  });

  it("says nothing of a line a refusal stopped, or one past the end", async () => {
    const h = harness();
    const first = h.reader.want(0, 1);
    h.answer({ status: 403, body: { code: "forbidden" }, retryAfter: null });
    await first;
    expect(lineWaitWords(h.reader, h.store, 9)).toBeNull();
    const closed = harness();
    const read = closed.reader.want(0, 1);
    closed.answer(page([{ i: 0, t: 1, c: "x" }], 3, null, "complete"));
    await read;
    expect(lineWaitWords(closed.reader, closed.store, 2)).toBe("Loading line 3.");
    expect(lineWaitWords(closed.reader, closed.store, 3)).toBeNull();
  });
});
