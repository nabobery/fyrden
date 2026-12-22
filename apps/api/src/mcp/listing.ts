import type { TokenRecord } from "@fyrden/adapters-cloudflare/auth";
import {
  type OperationDef,
  registry,
  TOOLSETS,
  type Toolset,
  toolsetOf,
} from "@fyrden/api-contract";
import { hasPermission, sessionRefusal } from "../ops/execute.js";

export type McpOperation = OperationDef & { mcp: Exclude<OperationDef["mcp"], false> };

/** Every operation with an MCP tool, in registry order: what `tools/call` dispatches. */
export const MCP_OPERATIONS: readonly McpOperation[] = (registry as readonly OperationDef[]).filter(
  (op): op is McpOperation => op.mcp !== false,
);

export type ListingCaller = Pick<
  TokenRecord,
  "type" | "principalType" | "isInstanceAdmin" | "scopes" | "grantId"
>;

/**
 * Whether `tools/list` offers a tool to the caller: one its credential,
 * principal type and token scopes let it call at all, in the toolsets it
 * asked for (all when null). Never authorization: every tool stays
 * callable, and the executor checks each call on its own.
 */
export function listsTool(
  op: McpOperation,
  caller: ListingCaller,
  toolsets: ReadonlySet<Toolset> | null,
): boolean {
  if (toolsets !== null && !toolsets.has(toolsetOf(op) as Toolset)) return false;
  if (sessionRefusal(op, caller) !== undefined) return false;
  if (!op.principals.includes(caller.principalType)) return false;
  if (op.refusesDelegated && caller.grantId !== null) return false;
  return hasPermission(op.permission, caller);
}

/**
 * The toolsets an `/mcp` URL asks for: `?toolset=` names one or more,
 * comma-separated or repeated; null when it names none.
 */
export function requestedToolsets(
  url: URL,
): { ok: true; toolsets: ReadonlySet<Toolset> | null } | { ok: false; detail: string } {
  const values = url.searchParams.getAll("toolset");
  if (values.length === 0) return { ok: true, toolsets: null };
  const names = values.flatMap((value) => value.split(","));
  if (names.some((name) => !(TOOLSETS as readonly string[]).includes(name)))
    return {
      ok: false,
      detail: `toolset takes these names, comma-separated: ${TOOLSETS.join(", ")}.`,
    };
  return { ok: true, toolsets: new Set(names as Toolset[]) };
}
