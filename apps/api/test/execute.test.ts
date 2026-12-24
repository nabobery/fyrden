import { env } from "cloudflare:workers";
import type { TokenRecord } from "@fyrden/adapters-cloudflare/auth";
import { createLogger, createMetrics } from "@fyrden/adapters-cloudflare/obs";
import { createFakeDataset } from "@fyrden/adapters-cloudflare/obs/testing";
import type { OperationDef } from "@fyrden/api-contract";
import { AUTHENTICATED, defineOperation, INSTANCE_ADMIN, NoContent } from "@fyrden/api-contract";
import { uniqueId } from "@fyrden/testing";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  executeOperation,
  type Handlers,
  type ListResult,
  listResult,
  type OpContext,
  OperationError,
  type StatusResult,
  statusResult,
} from "../src/ops/execute.js";
import { handlers } from "../src/ops/handlers.js";

const writeOp = defineOperation({
  id: "test.write",
  method: "POST",
  path: "/test",
  summary: "A write",
  input: z.object({ value: z.string() }),
  output: z.object({ ok: z.boolean() }),
  permission: AUTHENTICATED,
  principals: ["user"],
  rateLimit: "write",
  idempotency: "key",
  mcp: false,
});

const putOp = defineOperation({
  id: "test.put",
  method: "PUT",
  path: "/test/{name}",
  summary: "A write that creates or updates",
  input: z.object({ name: z.string() }),
  output: NoContent,
  successStatuses: [201, 204],
  permission: AUTHENTICATED,
  principals: ["user"],
  rateLimit: "write",
  idempotency: "key",
  mcp: false,
});

const countedOp = defineOperation({
  id: "test.counted",
  method: "GET",
  path: "/test/counted",
  summary: "A counted list",
  input: z.object({ page: z.number().default(1), per_page: z.number().default(30) }),
  output: z.array(z.string()),
  countedList: true,
  permission: AUTHENTICATED,
  principals: ["user"],
  rateLimit: "read",
  idempotency: "none",
  mcp: false,
});

const record = { id: "tok_1", principalType: "user", scopes: [] as string[] } as TokenRecord;

function ctx(mode: "read" | "write", fresh: boolean): OpContext {
  return {
    env,
    auth: record,
    authState: {
      record,
      mode,
      verifyForWrite: vi.fn(async () =>
        fresh ? { ok: true as const, record } : { ok: false as const, reason: "revoked" as const },
      ),
    },
    log: createLogger({}, () => {}),
    metrics: createMetrics(createFakeDataset().dataset),
    requestId: "req-exec",
    requestHost: "api.fyrden.test",
    requestOrigin: "https://api.fyrden.test",
    waitUntil: () => {},
  };
}

describe("a countedList operation", () => {
  const run = (op: OperationDef, answer: unknown) =>
    executeOperation(op, async () => answer as never, ctx("read", true), {});

  it("answers its items, with how many there are in all beside them", async () => {
    expect(await run(countedOp, listResult(["a"], 7))).toEqual({
      ok: true,
      output: ["a"],
      total: 7,
    });
  });

  it("is a bug without a total, as a total is anywhere else", async () => {
    await expect(run(countedOp, ["a"])).rejects.toThrow("answered without a total");
    await expect(run(countedOp, { items: ["a"], total: 1 })).rejects.toThrow(
      "answered without a total",
    );
    for (const total of [-1, 0, 1.5, Number.NaN])
      await expect(run(countedOp, listResult(["a"], total))).rejects.toThrow("total");
    const { countedList: _, ...plain } = countedOp;
    await expect(run(plain as unknown as OperationDef, listResult(["a"], 1))).rejects.toThrow(
      "is no countedList",
    );
  });

  it("is typed to answer a list result", () => {
    const handler = async () => listResult(["a"], 1);
    const typed: Promise<ListResult<string[]>> = handler();
    // @ts-expect-error a plain array is no ListResult
    const bare: ListResult<string[]> = ["a"];
    expect([typed, bare]).toHaveLength(2);
  });
});

describe("Handlers (checked by tsc)", () => {
  it("requires a handler for every registry operation, with its own types", () => {
    // @ts-expect-error meta.whoami has no handler
    const missing: Handlers = {};
    const wrongOutput: Handlers = {
      // @ts-expect-error the output does not match meta.whoami's schema
      "meta.whoami": async () => ({ id: 1 }),
    };
    const extra: Handlers = {
      ...handlers,
      // @ts-expect-error no registry operation has this id
      "meta.unknown": async () => ({}),
    };
    expect([missing, wrongOutput, extra]).toHaveLength(3);
  });

  it("takes a status result only as made by statusResult, never a plain object of its shape", () => {
    const made: StatusResult<201, null> = statusResult(201, null);
    // @ts-expect-error a plain object is not a StatusResult, which the executor checks at run time
    const plain: StatusResult<201, null> = { status: 201, output: null };
    expect([made, plain]).toHaveLength(2);
  });
});

describe("executeOperation", () => {
  it.each([
    ["an unknown permission, for anyone (fails closed)", "repo:write", true],
    ["instance:admin, for a non-admin", INSTANCE_ADMIN, false],
    [
      "instance:admin, for an admin whose token is scoped to something else",
      INSTANCE_ADMIN,
      true,
      ["contents:read"],
    ],
    ["a repository write, for a token scoped to reads", "contents:write", false, ["contents:read"]],
    ["any permission, for a token whose only scope is unknown", "contents:read", false, ["repo"]],
  ])("denies %s", async (_, permission, admin, scopes: string[] = []) => {
    const op = { ...writeOp, permission: permission as OperationDef["permission"] };
    const handler = vi.fn(async () => ({ ok: true }));
    const c: OpContext = {
      ...ctx("write", true),
      auth: { ...record, isInstanceAdmin: admin, scopes } as TokenRecord,
    };
    const result = await executeOperation(op, handler, c, { value: "x" });
    expect(result).toMatchObject({
      ok: false,
      problem: { status: 403, code: "missing_permission", missing_permission: permission },
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("leaves repository and account permissions to the handler once scopes allow them", async () => {
    for (const [permission, scopes] of [
      ["contents:write", []],
      ["contents:read", ["contents:write"]],
      ["repos:create", ["repos:create"]],
    ] as const) {
      const handler = vi.fn(async () => ({ ok: true }));
      const c: OpContext = {
        ...ctx("write", true),
        auth: { ...record, scopes: [...scopes] } as TokenRecord,
      };
      const result = await executeOperation({ ...writeOp, permission }, handler, c, { value: "x" });
      expect(result.ok, permission).toBe(true);
      expect(handler).toHaveBeenCalledOnce();
    }
  });

  it("checks instance:admin against the re-verified record, not the cached one", async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const cached = { ...record, isInstanceAdmin: true } as TokenRecord;
    const demoted = { ...record, isInstanceAdmin: false } as TokenRecord;
    const c: OpContext = {
      ...ctx("read", true),
      auth: cached,
      authState: {
        record: cached,
        mode: "read",
        verifyForWrite: async () => ({ ok: true as const, record: demoted }),
      },
    };
    const result = await executeOperation({ ...writeOp, permission: INSTANCE_ADMIN }, handler, c, {
      value: "x",
    });
    expect(result).toMatchObject({
      ok: false,
      problem: { status: 403, code: "missing_permission" },
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("turns an OperationError from a handler into its problem, and rethrows anything else", async () => {
    const c = ctx("write", true);
    const conflict = await executeOperation(
      writeOp,
      async () => {
        throw new OperationError(409, "handle_taken", "taken");
      },
      c,
      { value: "x" },
    );
    expect(conflict).toMatchObject({ ok: false, problem: { status: 409, code: "handle_taken" } });
    await expect(
      executeOperation(
        writeOp,
        async () => {
          throw new Error("bug");
        },
        c,
        { value: "x" },
      ),
    ).rejects.toThrow("bug");
  });

  it("re-verifies on the D1 primary before a write on a read-verified request", async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const c = ctx("read", false);
    const result = await executeOperation(writeOp, handler, c, { value: "x" });
    expect(result).toMatchObject({ ok: false, problem: { status: 401, code: "invalid_token" } });
    expect(handler).not.toHaveBeenCalled();
  });

  it("hands the handler the record the primary returned, not the cached one", async () => {
    const cached = { ...record, isInstanceAdmin: true, scopes: ["admin"] } as TokenRecord;
    const fresh = { ...record, isInstanceAdmin: false, scopes: [] } as TokenRecord;
    const c: OpContext = {
      ...ctx("read", true),
      auth: cached,
      authState: {
        record: cached,
        mode: "read",
        verifyForWrite: async () => ({ ok: true as const, record: fresh }),
      },
    };
    const seen: TokenRecord[] = [];
    const result = await executeOperation(
      writeOp,
      async (handlerCtx) => {
        seen.push(handlerCtx.auth, handlerCtx.authState.record);
        return { ok: true };
      },
      c,
      { value: "x" },
    );
    expect(result.ok).toBe(true);
    expect(seen).toEqual([fresh, fresh]);
  });

  it("checks the principal type against the re-verified record", async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const agent = { ...record, principalType: "agent" } as TokenRecord;
    const c: OpContext = {
      ...ctx("read", true),
      authState: {
        record,
        mode: "read",
        verifyForWrite: async () => ({ ok: true as const, record: agent }),
      },
    };
    const result = await executeOperation(writeOp, handler, c, { value: "x" });
    expect(result).toMatchObject({ ok: false, problem: { status: 403 } });
    expect(handler).not.toHaveBeenCalled();
  });

  it("does not re-verify a request already verified for writing", async () => {
    const c = ctx("write", false);
    const result = await executeOperation(writeOp, async () => ({ ok: true }), c, { value: "x" });
    expect(result).toEqual({ ok: true, output: { ok: true } });
    expect(c.authState.verifyForWrite).not.toHaveBeenCalled();
  });

  it("rejects a principal type the operation does not allow, before the handler", async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const c = { ...ctx("write", true), auth: { ...record, principalType: "agent" } as TokenRecord };
    const result = await executeOperation(writeOp, handler, c, { value: "x" });
    expect(result).toMatchObject({ ok: false, problem: { status: 403 } });
    expect(handler).not.toHaveBeenCalled();
  });

  it("returns a 422 problem for invalid input", async () => {
    const result = await executeOperation(writeOp, async () => ({ ok: true }), ctx("write", true), {
      value: 1,
    });
    expect(result).toMatchObject({
      ok: false,
      problem: { status: 422, code: "invalid_input", request_id: "req-exec" },
    });
  });
});

describe("executeOperation's permission decision (onPermission)", () => {
  const pat = (scopes: string[]) =>
    ({ ...record, type: "pat", grantId: null, scopes }) as TokenRecord;

  it("names the scope a token lacks alone, before the handler would run", async () => {
    const decided = vi.fn();
    const handler = vi.fn(async () => ({ ok: true }));
    const c: OpContext = { ...ctx("write", true), auth: pat(["contents:read"]) };
    const result = await executeOperation(
      { ...writeOp, permission: "contents:write" },
      handler,
      c,
      { value: "x" },
      { onPermission: decided },
    );
    expect(result).toMatchObject({ ok: false, problem: { code: "missing_permission" } });
    expect(decided.mock.calls).toEqual([["contents:write"]]);
    expect(handler).not.toHaveBeenCalled();
  });

  it("names none once the permission passes, before the handler runs", async () => {
    const decided = vi.fn();
    const handler = vi.fn(async () => {
      expect(decided.mock.calls).toEqual([[undefined]]);
      return { ok: true };
    });
    const c: OpContext = { ...ctx("write", true), auth: pat(["contents:write"]) };
    await executeOperation(
      { ...writeOp, permission: "contents:write" },
      handler,
      c,
      { value: "x" },
      {
        onPermission: decided,
      },
    );
    expect(handler).toHaveBeenCalledOnce();
  });

  it("is not asked for a refusal before the permission check", async () => {
    for (const [name, op, c] of [
      ["primary re-verification fails", writeOp, ctx("read", false)],
      [
        "a session's alone",
        { ...writeOp, permission: "emails:read" },
        { ...ctx("write", true), auth: pat([]) },
      ],
    ] as const) {
      const decided = vi.fn();
      const result = await executeOperation(
        op as OperationDef,
        vi.fn(),
        c,
        { value: "x" },
        {
          onPermission: decided,
        },
      );
      expect([name, result.ok, decided.mock.calls]).toEqual([name, false, []]);
    }
  });
});

describe("executeOperation with an Idempotency-Key", () => {
  const keyed = (key: string, tokenId = "tok_idem") => {
    const auth = { ...record, id: tokenId } as TokenRecord;
    return [
      { ...ctx("write", true), auth, authState: { ...ctx("write", true).authState, record: auth } },
      key,
    ] as const;
  };

  it("runs a handler once, and replays its answer", async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const [c, key] = keyed(crypto.randomUUID());
    const first = await executeOperation(
      writeOp,
      handler,
      c,
      { value: "a" },
      { idempotencyKey: key },
    );
    const again = await executeOperation(
      writeOp,
      handler,
      c,
      { value: "a" },
      { idempotencyKey: key },
    );
    expect(first).toEqual({ ok: true, output: { ok: true } });
    expect(again).toEqual({ ok: true, output: { ok: true }, status: 200, replayed: true });
    expect(handler).toHaveBeenCalledTimes(1);
    const [other] = keyed(key, "tok_other");
    await executeOperation(writeOp, handler, other, { value: "a" }, { idempotencyKey: key });
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("never runs again after a handler that threw or answered the wrong shape", async () => {
    for (const handler of [
      vi.fn(async () => {
        throw new Error("after a change");
      }),
      vi.fn(async () => ({ wrong: 1 }) as unknown as { ok: boolean }),
    ]) {
      const [c, key] = keyed(crypto.randomUUID());
      await expect(
        executeOperation(writeOp, handler, c, { value: "a" }, { idempotencyKey: key }),
      ).rejects.toThrow();
      const retry = await executeOperation(
        writeOp,
        handler,
        c,
        { value: "a" },
        {
          idempotencyKey: key,
        },
      );
      expect(retry).toMatchObject({ ok: false, problem: { code: "idempotent_outcome_unknown" } });
      expect(handler).toHaveBeenCalledTimes(1);
    }
  });

  it("lets only the execution that holds a key record its outcome", async () => {
    const { startIdempotent, finishIdempotent } = await import("../src/rest/idempotency.js");
    const key = crypto.randomUUID();
    const request = { tokenId: "tok_owner", key, opId: "test.write", hash: "h", now: Date.now() };
    const stale = await startIdempotent(env, request);
    if (stale.kind !== "run") throw new Error(stale.kind);
    await env.DIRECTORY.prepare("UPDATE idempotency_keys SET expires_at = 1 WHERE key = ?")
      .bind(key)
      .run();
    const current = await startIdempotent(env, { ...request, now: Date.now() });
    if (current.kind !== "run") throw new Error(current.kind);
    await finishIdempotent(env, stale.claim, {
      kind: "answer",
      status: 200,
      body: { stale: true },
    });
    await finishIdempotent(env, stale.claim, { kind: "forget" });
    const row = await env.DIRECTORY.prepare(
      "SELECT claim_id, state, response FROM idempotency_keys WHERE key = ?",
    )
      .bind(key)
      .first<{ claim_id: string; state: string; response: string | null }>();
    expect(row).toEqual({ claim_id: current.claim.claimId, state: "running", response: null });
  });
});

describe("executeOperation for an operation whose outcome decides its status", () => {
  const keyed = () => {
    const auth = { ...record, id: uniqueId("tok") } as TokenRecord;
    return {
      ...ctx("write", true),
      auth,
      authState: { ...ctx("write", true).authState, record: auth },
    };
  };

  it("answers the status the handler gives, with no output", async () => {
    for (const status of [201, 204] as const) {
      const result = await executeOperation(
        putOp,
        async () => statusResult(status, null),
        ctx("write", true),
        { name: "a" },
      );
      expect(result).toEqual({ ok: true, output: null, status });
    }
  });

  it("replays each answer's own status", async () => {
    for (const status of [201, 204] as const) {
      const handler = vi.fn(async () => statusResult(status, null));
      const c = keyed();
      const key = uniqueId("key");
      const first = await executeOperation(
        putOp,
        handler,
        c,
        { name: "a" },
        { idempotencyKey: key },
      );
      const again = await executeOperation(
        putOp,
        handler,
        c,
        { name: "a" },
        { idempotencyKey: key },
      );
      expect(first).toEqual({ ok: true, output: null, status });
      expect(again).toEqual({ ok: true, output: null, status, replayed: true });
      expect(handler).toHaveBeenCalledOnce();
    }
  });

  it("refuses a status it does not declare, or none, as a server bug, and never runs it again", async () => {
    const undeclared = [
      ["a status outside its list", async () => statusResult(205, null)],
      ["a bare output", async () => null],
      ["an output that is not null", async () => statusResult(201, { ok: true })],
    ] as const;
    for (const [what, answer] of undeclared) {
      const handler = vi.fn(answer) as unknown as () => Promise<StatusResult<201 | 204, null>>;
      const c = keyed();
      const key = uniqueId("key");
      await expect(
        executeOperation(putOp, handler, c, { name: "a" }, { idempotencyKey: key }),
        what,
      ).rejects.toThrow();
      const retry = await executeOperation(
        putOp,
        handler,
        c,
        { name: "a" },
        { idempotencyKey: key },
      );
      expect(retry, what).toMatchObject({
        ok: false,
        problem: { code: "idempotent_outcome_unknown" },
      });
      expect(handler, what).toHaveBeenCalledOnce();
    }
  });

  it("refuses a status from an operation that declares none", async () => {
    const handler = vi.fn(async () => statusResult(201, { ok: true })) as unknown as () => Promise<{
      ok: boolean;
    }>;
    await expect(
      executeOperation(writeOp, handler, ctx("write", true), { value: "x" }),
    ).rejects.toThrow(/test.write/);
  });
});

describe("rate classes", () => {
  const limiters = (refused: OperationDef["rateLimit"]) => {
    const limiter = (rateClass: OperationDef["rateLimit"]) => ({
      limit: vi.fn(async () => ({ success: rateClass !== refused })),
    });
    return {
      RATE_LIMIT_READ: limiter("read"),
      RATE_LIMIT_WRITE: limiter("write"),
      RATE_LIMIT_EXPENSIVE: limiter("expensive"),
    };
  };
  const binding = {
    read: "RATE_LIMIT_READ",
    write: "RATE_LIMIT_WRITE",
    expensive: "RATE_LIMIT_EXPENSIVE",
  } as const;
  const run = (rateClass: OperationDef["rateLimit"], bindings: ReturnType<typeof limiters>) => {
    const handler = vi.fn(async () => ({ ok: true }));
    const base = ctx("write", true);
    const auth = { ...record, id: uniqueId("tok"), sourceId: uniqueId("src") } as TokenRecord;
    const c: OpContext = {
      ...base,
      auth,
      authState: { ...base.authState, record: auth },
      env: { ...env, ...bindings } as unknown as Env,
    };
    return {
      auth,
      handler,
      result: executeOperation({ ...writeOp, rateLimit: rateClass }, handler, c, { value: "x" }),
    };
  };
  const classes = ["read", "write", "expensive"] as const;

  it.each(classes)("spends only the %s bucket, keyed by the token's source", async (rateClass) => {
    const bindings = limiters(rateClass);
    const { auth, handler, result } = run(rateClass, bindings);
    expect(await result).toMatchObject({
      ok: false,
      problem: { status: 429, code: "rate_limited" },
    });
    expect(handler).not.toHaveBeenCalled();
    expect(bindings[binding[rateClass]].limit).toHaveBeenCalledExactlyOnceWith({
      key: auth.sourceId,
    });
    for (const other of classes.filter((c) => c !== rateClass))
      expect(bindings[binding[other]].limit).not.toHaveBeenCalled();
  });

  it.each(
    classes.flatMap((rateClass) =>
      classes.filter((spent) => spent !== rateClass).map((spent) => [rateClass, spent] as const),
    ),
  )("runs an operation of the %s class while the %s bucket is spent", async (rateClass, spent) => {
    const { handler, result } = run(rateClass, limiters(spent));
    expect(await result).toEqual({ ok: true, output: { ok: true } });
    expect(handler).toHaveBeenCalledOnce();
  });
});
