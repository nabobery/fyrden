import { env } from "cloudflare:workers";
import type { TokenRecord } from "@fyrden/adapters-cloudflare/auth";
import { createLogger, createMetrics } from "@fyrden/adapters-cloudflare/obs";
import { createFakeDataset } from "@fyrden/adapters-cloudflare/obs/testing";
import { type OperationDef, registry } from "@fyrden/api-contract";
import {
  isPermission,
  PRINCIPAL_TYPES,
  type PrincipalType,
  permissionDef,
  TOKEN_TYPES,
  type TokenType,
} from "@fyrden/domain";
import { describe, expect, it, vi } from "vitest";
import { executeOperation, type OpContext } from "../src/ops/execute.js";

// The executor both surfaces share (REST's routes and MCP's tools) refuses,
// for every registry operation, a principal type the operation does not
// allow and a credential other than a session on a session-only permission,
// before the handler runs. The caller is otherwise as strong as can be: an
// instance administrator whose token has its full rights.

const OPEN_TO_EVERY_TYPE = ["meta.signing_keys.list", "meta.whoami"];

const allow = { limit: async () => ({ success: true }) };

function ctx(type: TokenType, principalType: PrincipalType): OpContext {
  const record = {
    id: "tok_deny",
    type,
    principalId: "usr_deny",
    principalType,
    principalHandle: "deny",
    isInstanceAdmin: true,
    lifecycleGen: 0,
    scopes: [],
    repoIds: null,
    act: [],
    grantId: null,
  } as unknown as TokenRecord;
  return {
    env: {
      ...env,
      RATE_LIMIT_READ: allow,
      RATE_LIMIT_WRITE: allow,
      RATE_LIMIT_EXPENSIVE: allow,
    } as unknown as Env,
    auth: record,
    authState: { record, mode: "write", verifyForWrite: async () => ({ ok: true, record }) },
    log: createLogger({}, () => {}),
    metrics: createMetrics(createFakeDataset().dataset),
    requestId: "req-deny",
    requestHost: "api.fyrden.test",
    requestOrigin: "https://api.fyrden.test",
    waitUntil: () => {},
  };
}

const sessionOnly = (op: OperationDef) =>
  isPermission(op.permission) && permissionDef(op.permission).sessionOnly === true;

async function refusal(op: OperationDef, c: OpContext) {
  const handler = vi.fn(async () => {
    throw new Error(`${op.id}'s handler ran`);
  });
  const result = await executeOperation(op, handler, c, {});
  expect(handler).not.toHaveBeenCalled();
  return result.ok ? "allowed" : `${result.problem.status} ${result.problem.code}`;
}

describe("the executor", () => {
  it("is open to every principal type only on the operations named here", () => {
    const open = registry.filter((op) => PRINCIPAL_TYPES.every((t) => op.principals.includes(t)));
    expect(open.map((op) => op.id).sort()).toEqual(OPEN_TO_EVERY_TYPE);
  });

  it("refuses each principal type an operation does not allow", async () => {
    const refused: string[] = [];
    for (const op of registry)
      for (const type of PRINCIPAL_TYPES.filter((t) => !op.principals.includes(t)))
        refused.push(
          `${op.id} ${type}: ${await refusal(op, ctx(sessionOnly(op) ? "ses" : "pat", type))}`,
        );
    expect(refused.length).toBeGreaterThan(registry.length);
    expect(refused.filter((r) => !r.endsWith(": 403 principal_type_not_allowed"))).toEqual([]);
  });

  it("refuses every credential but a session on a session-only operation", async () => {
    const ops = registry.filter(sessionOnly);
    expect(ops.length).toBeGreaterThan(0);
    const refused: string[] = [];
    for (const op of ops)
      for (const type of TOKEN_TYPES.filter((t) => t !== "ses"))
        refused.push(`${op.id} ${type}: ${await refusal(op, ctx(type, "user"))}`);
    expect(refused.filter((r) => !r.endsWith(": 403 session_required"))).toEqual([]);
  });
});
