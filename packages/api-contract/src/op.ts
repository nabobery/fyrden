import {
  AUTHENTICATED,
  isPermission,
  type Permission,
  PRINCIPAL_TYPES,
  type PrincipalType,
  permissionDef,
} from "@fyrden/domain";
import { z } from "zod";

export { AUTHENTICATED };

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Only an instance administrator may call the operation. */
export const INSTANCE_ADMIN = "instance:admin" satisfies Permission;
/** Reading the instance's operational state (instance administrators). */
export const INSTANCE_READ = "instance:read" satisfies Permission;

/**
 * One operation, declared once. REST routes, the OpenAPI document, MCP
 * tools and the SDK are all generated from these definitions.
 */
export interface OperationDef<
  I extends z.ZodObject = z.ZodObject,
  O extends z.ZodType = z.ZodType,
  Id extends string = string,
> {
  /** Stable id, `<area>.<verb>`; kept as a literal type so handler maps can require every id. */
  id: Id;
  method: HttpMethod;
  /**
   * OpenAPI-style path under /api, e.g. `/repos/{owner}/{repo}`. The last
   * parameter may be greedy, `{path+}`: it takes the rest of the path,
   * slashes included (a file path, a branch name).
   */
  path: string;
  summary: string;
  description?: string;
  /** All inputs: path parameters, then the query (GET) or JSON body (others). */
  input: I;
  output: O;
  /**
   * Permission the caller needs, from the permission table in
   * `@fyrden/domain`; `AUTHENTICATED` when any authenticated caller may.
   */
  permission: Permission | typeof AUTHENTICATED;
  /** Principal types allowed to call it at all. */
  principals: readonly PrincipalType[];
  rateLimit: "read" | "write" | "expensive";
  /** Non-GET operations take an Idempotency-Key. */
  idempotency: "none" | "key";
  /**
   * HTTP status of a successful response; 201 when the operation creates a
   * resource, 202 where GitHub answers it, 204 or 205 (with `NoContent` as
   * the output) where GitHub answers nothing (205: Reset Content, as
   * GitHub's marking a notification thread read). A `NoContent` operation
   * may also answer a fixed 201, which REST sends as an empty JSON object.
   */
  successStatus?: 200 | 201 | 202 | 204 | 205;
  /**
   * The statuses a `NoContent` operation answers when the outcome decides
   * it (REST sends a 201 as an empty JSON object, the others with no body).
   * Unverified: GitHub's secret `PUT` answers 201 when it
   * creates and 204 when it updates. Its handler returns
   * `statusResult(status, null)`; it declares no `successStatus`.
   */
  successStatuses?: readonly NoContentStatus[];
  /**
   * A GET whose output is GitHub's bare array, paged by `page` and
   * `per_page`: its handler answers `listResult(items, total)`, the items of
   * the page and how many there are in all, which only the REST answer's
   * `Link` carries.
   */
  countedList?: true;
  /** The response carries a secret, so idempotent replays omit it. */
  secretResponse?: boolean;
  /**
   * A write the read model's maintenance does not hold back: its own
   * controller's (pausing and resuming its writers), or one that revokes a
   * credential, stops a principal or takes access away, and starts no work
   * that writes the read model before maintenance ends (the events it sends
   * wait on their queue).
   */
  duringMaintenance?: boolean;
  /**
   * A GET whose REST answer carries an ETag of its body: a request whose
   * `If-None-Match` matches gets 304 Not Modified.
   */
  etag?: boolean;
  /**
   * A GET that must see a revoked or narrowed credential at once, as a
   * write does: re-verified on the directory's primary before its
   * permission is checked.
   */
  freshAuth?: boolean;
  /** Its REST answers, refusals too, are kept by no cache (`Cache-Control: private, no-store`). */
  noStore?: boolean;
  /**
   * A read of one repository that a public repository lets any caller make
   * without a role: a signed-in one within their token's limits, and, over
   * REST where the deployment serves anonymous reads, one with no
   * credential. Its answer must be safe for anyone to read.
   */
  publicRead?: true;
  /** A write whose `dry_run` input previews what it would do and changes nothing. */
  dryRun?: true;
  /** Its handler refuses every token delegated under a grant, whatever the grant holds. */
  refusesDelegated?: true;
  mcp:
    | false
    | {
        tool: string;
        title: string;
        description: string;
        readOnly: boolean;
        /**
         * Whether calling it again with the same arguments changes nothing
         * more; by default when it reads, sets (PUT) or removes (DELETE).
         */
        idempotent?: boolean;
        /**
         * Whether it may change or remove what is there, rather than only add;
         * by default when it sets (PUT), updates (PATCH) or removes (DELETE).
         */
        destructive?: boolean;
        /** Its toolset when its id's area does not decide it (`TOOLSET_AREAS`). */
        toolset?: Toolset;
      };
}

/** The groups of MCP tools a client may ask `tools/list` for (`/mcp?toolset=`). */
export const TOOLSETS = [
  "account",
  "activity",
  "admin",
  "ci",
  "code",
  "issues",
  "orgs",
  "pulls",
  "releases",
  "repos",
] as const;
export type Toolset = (typeof TOOLSETS)[number];

/**
 * Each operation's toolset by the longest of these prefixes its id starts
 * with. An MCP operation that matches none must name its own.
 */
export const TOOLSET_AREAS: Readonly<Record<string, Toolset>> = {
  "meta.": "account",
  "users.": "account",
  "agents.": "account",
  "grants.": "account",
  "quotas.user": "account",
  "feed.": "activity",
  "notifications.": "activity",
  "watching.": "activity",
  "admin.": "admin",
  "actions.": "ci",
  "checks.": "ci",
  "statuses.": "ci",
  "repos.actions.": "ci",
  "repos.environments.": "ci",
  "orgs.actions.": "ci",
  "orgs.runners.": "ci",
  "repos.archives.": "code",
  "repos.blame.": "code",
  "repos.branches.": "code",
  "repos.codeowners.": "code",
  "repos.commits.": "code",
  "repos.compare": "code",
  "repos.compare.": "code",
  "repos.contents.": "code",
  "repos.file_commits.": "code",
  "repos.paths.": "code",
  "repos.readme.": "code",
  "repos.refs.": "code",
  "repos.tags.": "code",
  "repos.trees.": "code",
  "uploads.": "code",
  "issues.": "issues",
  "labels.": "issues",
  "milestones.": "issues",
  "reactions.": "issues",
  "search.issues": "issues",
  "orgs.": "orgs",
  "quotas.org": "orgs",
  "costs.org": "orgs",
  "pulls.": "pulls",
  "reactions.review_comment.": "pulls",
  "stacks.": "pulls",
  "releases.": "releases",
  "repos.": "repos",
  "imports.": "repos",
  "stars.": "repos",
  "search.repositories": "repos",
};

const areaToolset = (id: string): Toolset | undefined => {
  let best: string | undefined;
  for (const prefix of Object.keys(TOOLSET_AREAS))
    if (id.startsWith(prefix) && (best === undefined || prefix.length > best.length)) best = prefix;
  return best === undefined ? undefined : TOOLSET_AREAS[best];
};

/** An MCP operation's toolset: its own, or its id's area's. */
export function toolsetOf(def: Pick<OperationDef, "id" | "mcp">): Toolset | undefined {
  if (def.mcp === false) return undefined;
  return def.mcp.toolset ?? areaToolset(def.id);
}

/** The statuses an operation may answer with no body. */
export type NoContentStatus = 201 | 204 | 205;

/**
 * The output of an operation that answers nothing (`successStatus` 204, 205
 * or 201, or `successStatuses`): `null` to its handler, idempotency replays
 * and the SDK; MCP a short text. REST sends no body, except for a 201: an
 * empty JSON object, as GitHub's (its `empty-object`), since clients such
 * as `gh` decode the body of every answer but a 204.
 */
export const NoContent = z.null().describe("No content.");

export const answersNothing = (def: Pick<OperationDef, "output">): boolean =>
  def.output === NoContent;

/** Whether an operation takes GitHub's page numbers: `page` and `per_page`. */
export const takesPageNumbers = (def: Pick<OperationDef, "input">): boolean =>
  "page" in def.input.shape && "per_page" in def.input.shape;

/**
 * Whether an operation takes page numbers and counts its items, in
 * `total_count` or beside its array (`countedList`): its REST answer links
 * the other pages (`Link`, as GitHub's), which clients such as `gh` follow.
 */
export const pagedByTotal = (
  def: Pick<OperationDef, "input" | "output" | "countedList">,
): boolean =>
  takesPageNumbers(def) &&
  (def.countedList === true ||
    (def.output instanceof z.ZodObject && "total_count" in def.output.shape));

/** Every status an operation answers on success. */
export const successStatusesOf = (
  def: Pick<OperationDef, "successStatus" | "successStatuses">,
): readonly number[] => def.successStatuses ?? [def.successStatus ?? 200];

export type Input<D extends OperationDef> = z.infer<D["input"]>;
export type Output<D extends OperationDef> = z.infer<D["output"]>;

export class RegistryError extends Error {
  override name = "RegistryError";
}

const ID = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9_]*)+$/;
const TOOL = /^[a-z][a-z0-9_]{0,63}$/;
const PATH = /^(\/([a-z0-9_-]+|\{[a-z_]+\}))*(\/\{[a-z_]+\+\})?$/;

export function pathParams(path: string): string[] {
  return [...path.matchAll(/\{([a-z_]+)\+?\}/g)].map((m) => m[1] as string);
}

/** The path as OpenAPI writes it: a greedy `{path+}` is `{path}`. */
export function openApiPath(path: string): string {
  return path.replace(/\{([a-z_]+)\+\}/g, "{$1}");
}

function validate(def: OperationDef): void {
  const fail = (reason: string) => {
    throw new RegistryError(`operation ${def.id || "<unnamed>"}: ${reason}`);
  };
  if (!ID.test(def.id)) fail("id must look like area.verb");
  if (!def.path || !PATH.test(def.path)) fail(`path ${def.path} is not a valid template`);
  if (!def.permission.trim()) fail("a permission is required");
  if (def.principals.length === 0) fail("at least one principal type is required");
  for (const p of def.principals)
    if (!PRINCIPAL_TYPES.includes(p)) fail(`unknown principal type ${p}`);
  if (def.permission !== AUTHENTICATED) {
    if (!isPermission(def.permission)) fail(`unknown permission ${def.permission}`);
    const held = permissionDef(def.permission as Permission);
    for (const p of def.principals)
      if (!held.principals.includes(p)) fail(`${p} principals cannot hold ${def.permission}`);
    // The executor re-verifies a token on the primary for non-GET methods only.
    if (def.method === "GET" && held.writes) fail("a GET operation cannot need a write permission");
  }
  if (def.method === "GET" && def.idempotency !== "none")
    fail("GET operations are naturally idempotent");
  if (def.method !== "GET" && def.idempotency !== "key")
    fail("non-GET operations require an Idempotency-Key");
  if (def.method === "GET" && def.successStatus === 201) fail("a GET operation cannot answer 201");
  if (def.successStatuses !== undefined) {
    if (!answersNothing(def))
      fail("only an operation whose output is NoContent has successStatuses");
    if (def.successStatus !== undefined) fail("successStatuses replaces successStatus");
    if (def.method === "GET") fail("a GET operation answers one status");
    const statuses = new Set<number>(def.successStatuses);
    if (statuses.size < 2 || statuses.size !== def.successStatuses.length)
      fail("successStatuses lists two or more distinct statuses");
    for (const status of statuses)
      if (status !== 201 && status !== 204 && status !== 205)
        fail(`successStatuses cannot list ${status}`);
  } else if (answersNothing(def)) {
    if (def.successStatus !== 201 && def.successStatus !== 204 && def.successStatus !== 205)
      fail("an operation whose output is NoContent answers 201, 204 or 205");
  } else if (def.successStatus === 204 || def.successStatus === 205)
    fail("an operation answers 204 or 205 only when its output is NoContent");
  if (
    def.countedList &&
    (def.method !== "GET" || !(def.output instanceof z.ZodArray) || !takesPageNumbers(def))
  )
    fail("a countedList operation is a GET of an array, paged by page and per_page");
  if (def.etag && answersNothing(def)) fail("an operation answering nothing has no ETag");
  if (def.secretResponse && answersNothing(def))
    fail("an operation answering nothing has no secret response");
  if (def.etag && def.method !== "GET") fail("only a GET operation answers with an ETag");
  if (def.mcp) {
    const { tool, readOnly, destructive, toolset } = def.mcp;
    if (!TOOL.test(tool)) fail(`MCP tool name ${tool} is invalid`);
    if (readOnly !== (def.method === "GET")) fail("MCP readOnly must match the HTTP method");
    if (readOnly && destructive !== undefined)
      fail("a read-only MCP tool declares no destructive hint");
    if (toolset !== undefined && !TOOLSETS.includes(toolset)) fail(`unknown toolset ${toolset}`);
    if (toolset !== undefined && toolset === areaToolset(def.id))
      fail("a toolset its id's area already gives is not named again");
    if (toolsetOf(def) === undefined) fail("an MCP tool needs a toolset");
  }
  if (def.publicRead) {
    if (def.method !== "GET") fail("a public read is a GET");
    if (!`${def.path}/`.startsWith("/repos/{owner}/{repo}/"))
      fail("a public read reads one repository, whose visibility decides it");
    const held = isPermission(def.permission) ? permissionDef(def.permission) : undefined;
    if (held?.resource !== "repo" || held.minRole !== "read")
      fail("a public read needs a repository permission its readers hold");
    if (def.secretResponse || def.freshAuth)
      fail("a public read answers no secret, nor fresh auth");
  }
  const dryRunInput = def.input.shape.dry_run as z.ZodType | undefined;
  if (def.dryRun) {
    if (def.method === "GET") fail("a dry run previews a write");
    const keeps = (value: boolean) => dryRunInput?.safeParse(value).data === value;
    if (!keeps(true) || !keeps(false) || dryRunInput?.safeParse("true").success)
      fail("a dry run needs a boolean dry_run input");
  } else if (dryRunInput !== undefined) fail("an operation taking dry_run declares dryRun");
  if (def.refusesDelegated && !def.principals.includes("agent"))
    fail("only an operation an agent may call refuses delegated tokens");
  const shape = def.input.shape;
  for (const param of pathParams(def.path))
    if (!(param in shape)) fail(`path parameter {${param}} missing from input`);
}

/**
 * Validates and freezes one operation definition. An operation declaring
 * `successStatuses` or `countedList` keeps their literal types, so its
 * handler is typed to answer them.
 */
export function defineOperation<
  const Id extends string,
  I extends z.ZodObject,
  O extends z.ZodType,
  const S extends readonly NoContentStatus[],
>(
  def: OperationDef<I, O, Id> & { successStatuses: S },
): OperationDef<I, O, Id> & {
  successStatuses: S;
};
export function defineOperation<
  const Id extends string,
  I extends z.ZodObject,
  O extends z.ZodType,
>(
  def: OperationDef<I, O, Id> & { successStatuses?: undefined; countedList: true },
): OperationDef<I, O, Id> & { countedList: true };
export function defineOperation<
  const Id extends string,
  I extends z.ZodObject,
  O extends z.ZodType,
>(
  def: OperationDef<I, O, Id> & { successStatuses?: undefined; countedList?: undefined },
): OperationDef<I, O, Id>;
export function defineOperation(def: OperationDef): OperationDef;
export function defineOperation(def: OperationDef): OperationDef {
  validate(def);
  return Object.freeze(def);
}

export type Registry = readonly OperationDef[];

/** Checks that ids, routes and MCP tool names are unique across the registry. */
export function defineRegistry<R extends readonly OperationDef[]>(ops: R): R {
  const seen = new Set<string>();
  const unique = (key: string, what: string) => {
    if (seen.has(key)) throw new RegistryError(`duplicate ${what}`);
    seen.add(key);
  };
  for (const op of ops) {
    validate(op);
    unique(`id:${op.id}`, `operation id ${op.id}`);
    unique(
      `route:${op.method} ${op.path.replace(/\{[a-z_]+\}/g, "{}").replace(/\{[a-z_]+\+\}/g, "{+}")}`,
      `route ${op.method} ${op.path}`,
    );
    if (op.mcp) unique(`tool:${op.mcp.tool}`, `MCP tool ${op.mcp.tool}`);
  }
  return Object.freeze(ops) as R;
}
