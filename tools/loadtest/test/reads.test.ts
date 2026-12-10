import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Reads } from "../git/lib/reads.ts";
import { inBatches } from "../git/lib/scenario.ts";

describe("Reads", () => {
  let server: Server;
  let origin = "";
  const seen: string[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers.authorization}`);
      const status = Number(new URL(req.url ?? "/", "http://local").searchParams.get("status"));
      res.writeHead(status, { "Content-Type": "application/json" }).end('{"answer":42}');
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((done) => server.close(() => done()));
  });

  it("times 200s only, and counts 429s apart from failures", async () => {
    const reads = new Reads();
    const caller = { origin, token: "fyd_synthetic_reads" };
    expect(await reads.get(caller, "/x?status=200")).toEqual({ answer: 42 });
    expect(await reads.get(caller, "/x?status=429")).toBeUndefined();
    expect(await reads.get(caller, "/x?status=503")).toBeUndefined();
    expect(await reads.get(caller, "/x?status=200")).toEqual({ answer: 42 });
    expect(reads.ms).toHaveLength(2);
    expect(reads.values("list")).toMatchObject({
      "list.count": 4,
      "list.failed": 1,
      "list.rate_limited": 1,
    });
    expect(reads.errors).toEqual(["GET /x: HTTP 503"]);
    expect(seen[0]).toBe("GET /api/x?status=200 Bearer fyd_synthetic_reads");
  });

  it("counts a request that could not connect as failed, without its query", async () => {
    const closed = createServer();
    await new Promise<void>((done) => closed.listen(0, "127.0.0.1", done));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((done) => closed.close(() => done()));
    const reads = new Reads();
    const caller = { origin: `http://127.0.0.1:${port}`, token: "fyd_synthetic_reads" };
    expect(await reads.get(caller, "/feed?since=cursor-value")).toBeUndefined();
    expect(reads.failed).toBe(1);
    expect(reads.errors[0]).toMatch(/^GET \/feed: /);
    expect(reads.errors[0]).not.toContain("cursor-value");
  });
});

describe("inBatches", () => {
  it("makes every item in order, never more than a batch at once", async () => {
    let running = 0;
    let most = 0;
    const made = await inBatches(7, 3, async (i) => {
      running++;
      most = Math.max(most, running);
      await Promise.resolve();
      running--;
      return i * 10;
    });
    expect(made).toEqual([0, 10, 20, 30, 40, 50, 60]);
    expect(most).toBe(3);
  });

  it("makes nothing for a count of 0", async () => {
    expect(await inBatches(0, 3, async () => 1)).toEqual([]);
  });
});
