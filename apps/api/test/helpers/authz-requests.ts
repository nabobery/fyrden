import { exports } from "cloudflare:workers";
import type { OperationDef } from "@fyrden/api-contract";
import type { Outcome } from "./authz-org-cases.js";

const ORIGIN = "https://fyrden.test";

/** An operation's path with every parameter filled; a parameter left without a value throws. */
export function fillPath(op: OperationDef, params: Readonly<Record<string, string>>): string {
  return op.path.replace(/\{([a-z_]+)\+?\}/g, (_, name: string) => {
    const value = params[name];
    if (value === undefined) throw new Error(`${op.id}: no value for {${name}}`);
    return encodeURIComponent(value);
  });
}

/**
 * Calls an operation over REST with a bearer token (none when `token` is
 * null): a GET's input is its query, a write's its body.
 */
export function callOperation(
  op: OperationDef,
  token: string | null,
  params: Readonly<Record<string, string>>,
  input: Record<string, unknown> = {},
): Promise<Response> {
  const get = op.method === "GET";
  const query =
    get && Object.keys(input).length > 0
      ? `?${new URLSearchParams(Object.entries(input).map(([k, v]) => [k, String(v)]))}`
      : "";
  return exports.default.fetch(`${ORIGIN}/api${fillPath(op, params)}${query}`, {
    method: op.method,
    headers: {
      ...(token !== null && { Authorization: `Bearer ${token}` }),
      ...(!get && { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() }),
    },
    ...(!get && { body: JSON.stringify(input) }),
  });
}

export async function outcomeOf(res: Response): Promise<Outcome> {
  if (res.ok) return { status: res.status };
  return { status: res.status, code: (await res.json<{ code: string }>()).code };
}

export const handleOf = (principalId: string) => principalId.toLowerCase().replace("_", "-");
