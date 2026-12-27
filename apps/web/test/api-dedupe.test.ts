import { describe, expect, it } from "vitest";
import { apiCall, apiFetch, apiGet } from "../app/lib/api.server.js";
import { fakeApi, json, ORIGIN } from "./helpers/context.js";

describe("per-request GET memoization", () => {
  it("shares one API.fetch call across concurrent and sequential GETs for the same path", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { context, calls } = fakeApi(async () => {
      await gate;
      return json({ value: 1 });
    });
    const request = new Request(`${ORIGIN}/ada/demo`);

    const first = apiCall<{ value: number }>(context, request, "GET", "/repos/ada/demo");
    const second = apiCall<{ value: number }>(context, request, "GET", "/repos/ada/demo");
    release();
    const [a, b] = await Promise.all([first, second]);
    const third = await apiGet<{ value: number }>(context, request, "/repos/ada/demo");

    expect(calls).toHaveLength(1);
    expect(a).toEqual({ status: 200, body: { value: 1 } });
    expect(b).toEqual(a);
    expect(third).toEqual({ value: 1 });
  });

  it("keeps distinct paths and query strings separate", async () => {
    let count = 0;
    const { context, calls } = fakeApi(() => json({ n: ++count }));
    const request = new Request(`${ORIGIN}/ada/demo`);

    const [a, b, c] = await Promise.all([
      apiCall<{ n: number }>(context, request, "GET", "/repos/ada/demo"),
      apiCall<{ n: number }>(context, request, "GET", "/repos/ada/demo?v=1"),
      apiCall<{ n: number }>(context, request, "GET", "/repos/ada/other"),
    ]);

    expect(calls).toHaveLength(3);
    expect([a.body.n, b.body.n, c.body.n].sort()).toEqual([1, 2, 3]);
  });

  it("scopes cached entries to both the Request and the RouterContextProvider", async () => {
    let n = 0;
    const first = fakeApi(() => json({ n: ++n }));
    const second = fakeApi(() => json({ n: ++n }));
    const reqA = new Request(`${ORIGIN}/ada/demo`);
    const reqB = new Request(`${ORIGIN}/ada/demo`);

    const a1 = await apiCall<{ n: number }>(first.context, reqA, "GET", "/repos/ada/demo");
    const b1 = await apiCall<{ n: number }>(first.context, reqB, "GET", "/repos/ada/demo");
    const a2 = await apiCall<{ n: number }>(second.context, reqA, "GET", "/repos/ada/demo");

    expect(first.calls).toHaveLength(2);
    expect(second.calls).toHaveLength(1);
    expect([a1.body.n, b1.body.n, a2.body.n]).toEqual([1, 2, 3]);
  });

  it.each(["POST", "PATCH", "DELETE"])(
    "clears the (request, context) GET cache before a %s",
    async (method) => {
      let version = 1;
      const { context, calls } = fakeApi((req) => {
        if (req.method !== "GET") {
          version += 1;
          return json({ ok: true });
        }
        return json({ version });
      });
      const request = new Request(`${ORIGIN}/ada/demo`);

      const before = await apiCall<{ version: number }>(context, request, "GET", "/repos/ada/demo");
      await apiCall(context, request, method, "/repos/ada/demo", { touch: true });
      const after = await apiCall<{ version: number }>(context, request, "GET", "/repos/ada/demo");

      expect(calls).toHaveLength(3);
      expect(before.body.version).toBe(1);
      expect(after.body.version).toBe(2);
    },
  );

  it.each([true, false])(
    "clears GETs on both sides of a direct write (failure: %s)",
    async (fails) => {
      const gate = Promise.withResolvers<void>();
      let reads = 0;
      const { context } = fakeApi(async (req) => {
        if (req.method === "GET") return json(++reads);
        await gate.promise;
        if (fails) throw new Error("write failed");
        return json({});
      });
      const request = new Request(ORIGIN);
      const read = () => apiGet<number>(context, request, "/repo");
      expect(await read()).toBe(1);
      const write = apiFetch(context, request, "POST", "/repo");
      const during = await read();
      gate.resolve();
      if (fails) await expect(write).rejects.toThrow("write failed");
      else await write;
      expect([during, await read()]).toEqual([2, 3]);
    },
  );

  it("evicts a rejected GET (binding throw or invalid JSON) so a retry calls API.fetch again", async () => {
    let attempt = 0;
    const { context, calls } = fakeApi(() => {
      attempt += 1;
      if (attempt === 1) throw new TypeError("binding refused");
      if (attempt === 2)
        return new Response("not-json", { headers: { "Content-Type": "application/json" } });
      return json({ ok: true });
    });
    const request = new Request(`${ORIGIN}/ada/demo`);

    await expect(apiCall(context, request, "GET", "/repos/ada/demo")).rejects.toThrow(
      "binding refused",
    );
    await expect(apiCall(context, request, "GET", "/repos/ada/demo")).rejects.toThrow(SyntaxError);
    const ok = await apiCall<{ ok: boolean }>(context, request, "GET", "/repos/ada/demo");

    expect(calls).toHaveLength(3);
    expect(ok).toEqual({ status: 200, body: { ok: true } });
  });
});
