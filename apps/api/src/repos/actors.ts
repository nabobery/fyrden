import { type ActorSummary, AGENT_ACTORS_FIELD } from "@fyrden/api-contract";
import { MAX_HANDLE_LENGTH } from "@fyrden/domain";
import type { OpContext } from "../ops/execute.js";

export type ActorRef = { readonly id: string };

/**
 * `T` as the repository object's shapes make it: each actor its id alone
 * (what webhook captures take a user for), without the agents' summaries.
 */
export type Unresolved<T> = T extends ActorSummary
  ? ActorRef
  : T extends readonly (infer U)[]
    ? Unresolved<U>[]
    : T extends object
      ? { [K in keyof T as K extends typeof AGENT_ACTORS_FIELD ? never : K]: Unresolved<T[K]> }
      : T;

const ACTOR_FIELDS: ReadonlySet<string> = new Set([
  "user",
  "actor",
  "merged_by",
  "closed_by",
  "assignee",
  "assignees",
  "resolved_by",
]);
const AGENTS_FIELD = "performed_via_agents";

const UNKNOWN = { login: null, type: "unknown" } as const;

export type ActorLookup = ReadonlyMap<string, Omit<ActorSummary, "id">>;

export const actorHooks: { beforeLookup?: () => Promise<void> } = {};

/**
 * The handles and types of `ids`, in one directory query however many there
 * are. A principal deleted, being deleted, not found, or neither a user nor
 * an agent is `unknown`, its login null.
 */
export async function actorsOf(ctx: OpContext, ids: Iterable<string>): Promise<ActorLookup> {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return new Map();
  await actorHooks.beforeLookup?.();
  ctx.metrics.count("d1.query", { db: "directory", op: "actors" });
  const { results } = await ctx.env.DIRECTORY.withSession("first-primary")
    .prepare(
      `SELECT id, handle, type FROM principals
       WHERE id IN (SELECT value FROM json_each(?1))
         AND type IN ('user', 'agent') AND handle IS NOT NULL
         AND lifecycle NOT IN ('deleting', 'deleted')`,
    )
    .bind(JSON.stringify(wanted))
    .all<{ id: string; handle: string; type: "user" | "agent" }>();
  return new Map(results.map((r) => [r.id, { login: r.handle, type: r.type }]));
}

const isRef = (value: unknown): value is ActorRef =>
  typeof value === "object" && value !== null && typeof (value as { id?: unknown }).id === "string";

const SUMMARY_GROWTH = `,"login":${JSON.stringify("x".repeat(MAX_HANDLE_LENGTH))},"type":"unknown"`
  .length;
const AGENTS_FIELD_GROWTH = `,"${AGENT_ACTORS_FIELD}":[]`.length;

/** The most bytes `withActors` adds to `value`'s JSON. */
export function actorGrowth(value: unknown): number {
  if (Array.isArray(value)) return value.reduce((n: number, item) => n + actorGrowth(item), 0);
  if (typeof value !== "object" || value === null) return 0;
  let n = 0;
  for (const [key, item] of Object.entries(value)) {
    if (ACTOR_FIELDS.has(key))
      n += (Array.isArray(item) ? item : [item]).filter(isRef).length * SUMMARY_GROWTH;
    else if (key === AGENTS_FIELD && Array.isArray(item))
      n +=
        AGENTS_FIELD_GROWTH +
        item.reduce((m: number, id) => m + JSON.stringify({ id }).length + SUMMARY_GROWTH + 1, 0);
    else n += actorGrowth(item);
  }
  return n;
}

function collect(value: unknown, ids: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collect(item, ids);
    return;
  }
  if (typeof value !== "object" || value === null) return;
  for (const [key, item] of Object.entries(value)) {
    if (ACTOR_FIELDS.has(key)) {
      for (const ref of Array.isArray(item) ? item : [item]) if (isRef(ref)) ids.add(ref.id);
    } else if (key === AGENTS_FIELD && Array.isArray(item)) {
      for (const id of item) if (typeof id === "string") ids.add(id);
    } else collect(item, ids);
  }
}

const summary = (lookup: ActorLookup, id: string): ActorSummary => ({
  id,
  ...(lookup.get(id) ?? UNKNOWN),
});

function apply(value: unknown, lookup: ActorLookup): unknown {
  if (Array.isArray(value)) return value.map((item) => apply(item, lookup));
  if (typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (ACTOR_FIELDS.has(key))
      out[key] = Array.isArray(item)
        ? item.map((ref) => (isRef(ref) ? summary(lookup, ref.id) : ref))
        : isRef(item)
          ? summary(lookup, item.id)
          : item;
    else if (key === AGENTS_FIELD && Array.isArray(item)) {
      out[key] = item;
      out[AGENT_ACTORS_FIELD] = item.map((id: string) => summary(lookup, id));
    } else out[key] = apply(item, lookup);
  }
  return out;
}

/**
 * `value` with each actor an answer names (`user`, `merged_by`,
 * `closed_by`, `assignee(s)`, `resolved_by`, `actor`, and the agents of
 * `performed_via_agents`) shown with its handle and type, all read in one
 * directory query. Only actors already in `value` are looked up: the
 * caller authorized `value` as a whole.
 */
export async function withActors<T>(ctx: OpContext, value: Unresolved<T>): Promise<T> {
  const ids = new Set<string>();
  collect(value, ids);
  return apply(value, await actorsOf(ctx, ids)) as T;
}

/** Only for the answer to a change already committed: an unreadable directory shows each actor `unknown`. */
export async function withActorsAfterWrite<T>(ctx: OpContext, value: Unresolved<T>): Promise<T> {
  const ids = new Set<string>();
  collect(value, ids);
  let lookup: ActorLookup;
  try {
    lookup = await actorsOf(ctx, ids);
  } catch (error) {
    ctx.log.warn("actors not read for a committed change", { error });
    lookup = new Map();
  }
  return apply(value, lookup) as T;
}
