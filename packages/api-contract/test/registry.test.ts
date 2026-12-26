import { isPermission } from "@fyrden/domain";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { compareCommits, getCommit, listCommitFiles, listCompareFiles } from "../ops/browse.js";
import { getContents, getTree } from "../ops/contents.js";
import { whoami } from "../ops/meta.js";
import { listStatuses } from "../ops/statuses.js";
import { IDEMPOTENCY_KEY, mcpInput, mcpTools } from "../src/mcp.js";
import {
  AUTHENTICATED,
  defineOperation,
  defineRegistry,
  NoContent,
  type OperationDef,
  openApiPath,
  pathParams,
  type Registry,
  RegistryError,
  successStatusesOf,
  toolsetOf,
} from "../src/op.js";
import { openApiDocument } from "../src/openapi.js";
import { registry } from "../src/registry.js";

const base = {
  id: "repo.get",
  method: "GET",
  path: "/repos/{owner}/{repo}",
  summary: "Get a repo",
  input: z.object({ owner: z.string(), repo: z.string() }),
  output: z.object({ id: z.string() }),
  permission: "metadata:read",
  principals: ["user"],
  rateLimit: "read",
  idempotency: "none",
  mcp: {
    tool: "get_repo",
    title: "Get repo",
    description: "Get a repo.",
    readOnly: true,
    toolset: "repos",
  },
} satisfies OperationDef;

describe("defineOperation", () => {
  it("accepts a complete definition", () => {
    expect(defineOperation(base).id).toBe("repo.get");
  });

  it.each([
    ["no permission", { permission: "" }, /permission is required/],
    ["blank permission", { permission: "   " }, /permission is required/],
    ["permission not in the table", { permission: "repo:read" }, /unknown permission repo:read/],
    ["a scope-like name that is no permission", { permission: "admin" }, /unknown permission/],
    [
      "a principal type that cannot hold the permission",
      { permission: "instance:admin", principals: ["agent"] },
      /agent principals cannot hold instance:admin/,
    ],
    ["a GET that needs a write permission", { permission: "contents:write" }, /write permission/],
    ["no principal types", { principals: [] }, /principal type/],
    ["unknown principal type", { principals: ["robot"] }, /unknown principal/],
    ["bad id", { id: "GetRepo" }, /id must/],
    ["bad path", { path: "repos/x" }, /not a valid template/],
    [
      "a greedy parameter before the end",
      { path: "/repos/{owner+}/{repo}" },
      /not a valid template/,
    ],
    ["an empty path", { path: "" }, /not a valid template/],
    ["path param missing from input", { path: "/repos/{owner}/{name}" }, /\{name\} missing/],
    [
      "a countedList that is no array",
      {
        countedList: true,
        input: z.object({
          owner: z.string(),
          repo: z.string(),
          page: z.number(),
          per_page: z.number(),
        }),
      },
      /countedList operation is a GET of an array/,
    ],
    [
      "a countedList without page numbers",
      { countedList: true, output: z.array(z.string()) },
      /countedList operation is a GET of an array/,
    ],
    [
      "a countedList that writes",
      {
        countedList: true,
        method: "POST",
        idempotency: "key",
        output: z.array(z.string()),
        input: z.object({
          owner: z.string(),
          repo: z.string(),
          page: z.number(),
          per_page: z.number(),
        }),
        mcp: false,
      },
      /countedList operation is a GET of an array/,
    ],
    ["GET with an idempotency key", { idempotency: "key" }, /naturally idempotent/],
    [
      "POST without an idempotency key",
      { method: "POST", mcp: false },
      /require an Idempotency-Key/,
    ],
    ["readOnly tool on a POST", { method: "POST", idempotency: "key" }, /readOnly/],
    ["bad tool name", { mcp: { ...base.mcp, tool: "Get Repo" } }, /tool name/],
    ["GET answering 201", { successStatus: 201 }, /cannot answer 201/],
    [
      "an ETag on a POST",
      { method: "POST", idempotency: "key", mcp: false, etag: true },
      /only a GET operation answers with an ETag/,
    ],
  ])("rejects %s", (_, change, message) => {
    expect(() => defineOperation({ ...base, ...change } as OperationDef)).toThrow(message);
  });
});

describe("operation metadata", () => {
  const write = {
    ...base,
    id: "repo.repair",
    method: "POST",
    path: "/repos/{owner}/{repo}/repair",
    permission: "administration:write",
    idempotency: "key",
    input: z.object({ owner: z.string(), repo: z.string(), dry_run: z.boolean().default(true) }),
    dryRun: true,
    mcp: { ...base.mcp, tool: "repair_repo", readOnly: false },
  } satisfies OperationDef;

  it("accepts a public read of one repository, a dry run, and a delegated refusal", () => {
    expect(defineOperation({ ...base, publicRead: true }).publicRead).toBe(true);
    expect(defineOperation(write).dryRun).toBe(true);
    expect(
      defineOperation({ ...base, principals: ["user", "agent"], refusesDelegated: true })
        .refusesDelegated,
    ).toBe(true);
  });

  it.each([
    ["a public read that writes", { ...write, publicRead: true }, /public read is a GET/],
    [
      "a public read of no repository",
      { publicRead: true, path: "/user/repos", input: z.object({}) },
      /reads one repository/,
    ],
    [
      "a public read under an instance permission",
      { publicRead: true, permission: "instance:read" },
      /repository permission/,
    ],
    ["a public read with fresh auth", { publicRead: true, freshAuth: true }, /fresh auth/],
    [
      "a public read only an administrator could make",
      { publicRead: true, permission: "administration:read" },
      /permission its readers hold/,
    ],
    ["a dry run that reads", { dryRun: true }, /previews a write/],
    [
      "a dry run without its input",
      { ...write, input: z.object({ owner: z.string(), repo: z.string() }) },
      /boolean dry_run input/,
    ],
    [
      "a dry run whose input is no boolean",
      { ...write, input: z.object({ owner: z.string(), repo: z.string(), dry_run: z.string() }) },
      /boolean dry_run input/,
    ],
    [
      "a dry run whose input does not keep the value asked for",
      {
        ...write,
        input: z.object({
          owner: z.string(),
          repo: z.string(),
          dry_run: z.boolean().transform((value) => !value),
        }),
      },
      /boolean dry_run input/,
    ],
    [
      "a dry_run input the operation does not declare",
      { ...write, dryRun: undefined },
      /declares dryRun/,
    ],
    [
      "a delegated refusal no agent could meet",
      { refusesDelegated: true },
      /only an operation an agent may call/,
    ],
    [
      "a destructive hint on a read-only tool",
      { mcp: { ...base.mcp, destructive: true } },
      /no destructive hint/,
    ],
    ["an MCP tool with no toolset", { mcp: { ...base.mcp, toolset: undefined } }, /toolset/],
    [
      "an unknown toolset",
      { mcp: { ...base.mcp, toolset: "everything" } },
      /unknown toolset everything/,
    ],
    [
      "a toolset its area already gives",
      { id: "repos.thing", mcp: { ...base.mcp, toolset: "repos" } },
      /already gives/,
    ],
  ])("rejects %s", (_, change, message) => {
    expect(() => defineOperation({ ...base, ...change } as OperationDef)).toThrow(message);
  });

  it("puts each tool in the toolset of its id's longest listed area", () => {
    const { toolset: _, ...unnamed } = base.mcp;
    const of = (id: string) => toolsetOf({ id, mcp: unnamed });
    expect(of("repos.get")).toBe("repos");
    expect(of("repos.contents.get")).toBe("code");
    expect(of("repos.actions.runs.list")).toBe("ci");
    expect(of("reactions.issue.create")).toBe("issues");
    expect(of("reactions.review_comment.create")).toBe("pulls");
    expect(of("unknown.area")).toBeUndefined();
    expect(toolsetOf({ id: "repos.get", mcp: false })).toBeUndefined();
  });

  it("marks as public reads only reads of one repository's contents, releases, pull requests and issues", () => {
    expect(
      registry
        .filter((op) => op.publicRead)
        .map((op) => op.id)
        .sort(),
    ).toEqual(
      [
        "checks.runs.list",
        "issues.comments.list",
        "issues.get",
        "issues.list",
        "pulls.comments.list",
        "pulls.files.list",
        "pulls.get",
        "pulls.list",
        "pulls.reviews.list",
        "pulls.status.get",
        "releases.get",
        "releases.get_by_tag",
        "releases.latest",
        "releases.list",
        "repos.branches.get",
        "repos.branches.list",
        "repos.commits.get",
        "repos.commits.list",
        "repos.contents.get",
        "repos.contents.root",
        "repos.get",
        "repos.readme.get",
        "repos.tags.list",
        "repos.trees.get",
        "stacks.summary",
        "statuses.combined",
      ].sort(),
    );
  });

  it("marks as dry runs only the operations that take dry_run", () => {
    expect(registry.filter((op) => op.dryRun).map((op) => op.id)).toEqual([
      "admin.effects.repair",
      "stacks.land",
    ]);
  });
});

describe("operations that answer nothing", () => {
  const write = {
    ...base,
    id: "repo.secret.put",
    method: "PUT",
    idempotency: "key",
    output: NoContent,
    mcp: false,
  } satisfies OperationDef;

  it.each([
    ["201 or 204 as the outcome decides", { successStatuses: [201, 204] }],
    ["a fixed 201", { successStatus: 201 }],
    ["a fixed 204", { successStatus: 204 }],
    ["a fixed 205", { successStatus: 205 }],
  ])("accepts %s", (_, change) => {
    const op = defineOperation({ ...write, ...change } as OperationDef);
    expect(op.successStatuses ?? op.successStatus).toEqual(
      "successStatuses" in change ? change.successStatuses : change.successStatus,
    );
  });

  it.each([
    [
      "successStatuses with a body",
      { output: z.object({ id: z.string() }), successStatuses: [201, 204] },
      /only an operation whose output is NoContent has successStatuses/,
    ],
    [
      "successStatuses beside successStatus",
      { successStatus: 204, successStatuses: [201, 204] },
      /successStatuses replaces successStatus/,
    ],
    [
      "successStatuses on a GET",
      { method: "GET", idempotency: "none", successStatuses: [201, 204] },
      /a GET operation answers one status/,
    ],
    ["one status listed", { successStatuses: [204] }, /two or more distinct/],
    ["an empty list", { successStatuses: [] }, /two or more distinct/],
    ["a status listed twice", { successStatuses: [204, 204] }, /two or more distinct/],
    ["a status with a body listed", { successStatuses: [200, 204] }, /cannot list 200/],
    [
      "a secret response with no body",
      { successStatuses: [201, 204], secretResponse: true },
      /answering nothing has no secret response/,
    ],
    [
      "a fixed no-body status with a secret response",
      { successStatus: 204, secretResponse: true },
      /answering nothing has no secret response/,
    ],
    ["NoContent without a status", {}, /NoContent answers 201, 204 or 205/],
    ["NoContent answering 200", { successStatus: 200 }, /NoContent answers 201, 204 or 205/],
    ["NoContent answering 202", { successStatus: 202 }, /NoContent answers 201, 204 or 205/],
    [
      "204 with a body",
      { output: z.object({ id: z.string() }), successStatus: 204 },
      /204 or 205 only when its output is NoContent/,
    ],
  ])("rejects %s", (_, change, message) => {
    expect(() => defineOperation({ ...write, ...change } as OperationDef)).toThrow(message);
  });

  it("types an operation as listing statuses only when it lists them", () => {
    // @ts-expect-error: a fixed status cannot be typed as a list of statuses.
    defineOperation<string, typeof write.input, typeof NoContent, readonly [201, 204]>({
      ...write,
      successStatus: 201,
    });
    const listed = defineOperation({ ...write, successStatuses: [201, 204] });
    const statuses: readonly [201, 204] = listed.successStatuses;
    expect(statuses).toEqual([201, 204]);
  });

  it("are documented with each status: 201 an empty JSON object, as GitHub's, the others no body", () => {
    const either = defineOperation({ ...write, successStatuses: [201, 204] });
    const created = defineOperation({
      ...write,
      id: "repo.variable.create",
      method: "POST",
      successStatus: 201,
    });
    const doc = openApiDocument(defineRegistry([either, created]), { version: "0.0.0" }) as {
      paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
    };
    const ops = doc.paths["/repos/{owner}/{repo}"];
    const created201 = {
      description: "Created",
      content: {
        "application/json": {
          schema: { type: "object", properties: {}, additionalProperties: false },
        },
      },
    };
    expect(ops?.put?.responses).toEqual({
      "201": created201,
      "204": { description: "No Content" },
      default: expect.anything(),
    });
    expect(ops?.post?.responses).toEqual({ "201": created201, default: expect.anything() });
  });
});

describe("greedy path parameters", () => {
  it("take the rest of the path as their last parameter, written plainly in OpenAPI", () => {
    const op = defineOperation({ ...base, path: "/repos/{owner}/{repo+}" } as OperationDef);
    expect(pathParams(op.path)).toEqual(["owner", "repo"]);
    expect(openApiPath(op.path)).toBe("/repos/{owner}/{repo}");
  });
});

describe("defineRegistry", () => {
  it("rejects duplicate ids, routes and tool names", () => {
    const other = { ...base, id: "repo.fetch", mcp: { ...base.mcp, tool: "fetch_repo" } };
    expect(() => defineRegistry([base, base])).toThrow(RegistryError);
    expect(() =>
      defineRegistry([
        base,
        { ...other, path: "/repos/{a}/{b}", input: z.object({ a: z.string(), b: z.string() }) },
      ]),
    ).toThrow(/duplicate route/);
    expect(() =>
      defineRegistry([base, { ...other, path: "/r/{owner}/{repo}", mcp: base.mcp }]),
    ).toThrow(/duplicate MCP tool/);
  });
});

interface PublishedOperation {
  readonly operationId: string;
  readonly responses: Record<string, unknown>;
  readonly "x-fyrden-permission": string;
  readonly "x-fyrden-principals": readonly string[];
}

function publishedOperations(): Map<string, PublishedOperation> {
  const { paths } = openApiDocument(registry, { version: "0.0.0" }) as {
    paths: Record<string, Record<string, PublishedOperation>>;
  };
  const published = new Map<string, PublishedOperation>();
  for (const [path, item] of Object.entries(paths))
    for (const [method, operation] of Object.entries(item))
      published.set(`${method.toUpperCase()} ${path}`, operation);
  return published;
}

const segmentsOf = (path: string): string[] =>
  path
    .split("/")
    .slice(1)
    .map((segment) => segment.replace(/^\{[a-z_]+\+\}$/, "{+}").replace(/^\{[a-z_]+\}$/, "{}"));

// As apps/api/src/rest/mount.ts routes them: `{name}` takes one segment, `{name+}` the rest.
function overlaps(a: readonly string[], b: readonly string[]): boolean {
  for (let i = 0; ; i++) {
    if (a[i] === "{+}") return b.length > i;
    if (b[i] === "{+}") return a.length > i;
    if (i === a.length || i === b.length) return a.length === b.length;
    if (a[i] !== "{}" && b[i] !== "{}" && a[i] !== b[i]) return false;
  }
}

function precedence(ops: Registry): string[] {
  const pairs: string[] = [];
  ops.forEach((later, j) => {
    for (const earlier of ops.slice(0, j))
      if (
        earlier.method === later.method &&
        overlaps(segmentsOf(earlier.path), segmentsOf(later.path))
      )
        pairs.push(`${earlier.id} > ${later.id}`);
  });
  return pairs;
}

describe("generated artifacts", () => {
  it("publishes each operation's route, statuses, permission and principals", async () => {
    const rows = [...publishedOperations()].map(([route, op]) =>
      [
        op.operationId,
        route,
        Object.keys(op.responses)
          .filter((status) => status !== "default")
          .join(","),
        op["x-fyrden-permission"],
        op["x-fyrden-principals"].join(","),
      ].join("  "),
    );
    await expect(`${rows.join("\n")}\n`).toMatchFileSnapshot("./operations.txt");
  });

  it("publishes every registry operation once, as the registry defines it", () => {
    const published = publishedOperations();
    expect(published.size).toBe(registry.length);
    for (const op of registry) {
      const route = `${op.method} ${openApiPath(op.path)}`;
      expect(published.get(route), route).toMatchObject({
        operationId: op.id,
        "x-fyrden-permission": op.permission,
        "x-fyrden-principals": op.principals,
      });
      expect(Object.keys(published.get(route)?.responses ?? {}).sort(), route).toEqual(
        [...successStatusesOf(op).map(String), ...(op.etag ? ["304"] : []), "default"].sort(),
      );
    }
  });

  it("lists each route an earlier one of the same method takes requests from", () => {
    expect(precedence(registry)).toEqual([
      "repos.rulesets.rule_suites.list > repos.rulesets.get",
      "repos.actions.secrets.public_key > repos.actions.secrets.get",
      "orgs.actions.secrets.public_key > orgs.actions.secrets.get",
      "repos.environments.secrets.public_key > repos.environments.secrets.get",
      "pulls.conflicts.get > pulls.comments.get",
      "pulls.required_checks.get > pulls.comments.get",
      "pulls.status.get > pulls.comments.get",
      "pulls.files.list > pulls.comments.get",
      "pulls.commits.list > pulls.comments.get",
      "stacks.get > pulls.comments.get",
      "pulls.comments.list > pulls.comments.get",
      "pulls.comments.get > pulls.threads.list",
      "pulls.comments.get > pulls.reviews.list",
      "pulls.comments.get > pulls.requested_reviewers.list",
      "pulls.comments.delete > pulls.requested_reviewers.remove",
      "pulls.comments.get > pulls.code_owners.get",
      "releases.latest > releases.get",
      "releases.retained.get > releases.get",
      "issues.references.list > issues.comments.get",
      "issues.labels.list > issues.comments.get",
      "issues.comments.list > issues.comments.get",
      "issues.unlock > issues.comments.delete",
      "issues.labels.clear > issues.comments.delete",
      "issues.assignees.remove > issues.comments.delete",
      "issues.comments.get > reactions.issue.list",
      "pulls.reviews.get > reactions.review_comment.list",
      "pulls.threads.unresolve > reactions.review_comment.delete",
      "issues.comments.get > watching.thread_get",
      "issues.comments.delete > watching.thread_delete",
      "statuses.list > repos.commits.get",
      "statuses.combined > repos.commits.get",
      "checks.runs.list > repos.commits.get",
      "repos.commits.files.list > repos.commits.get",
      "repos.compare.files.list > repos.compare",
      "orgs.runners.registration_tokens.cancel > orgs.runners.delete",
    ]);
    const reordered = registry.filter((op) => op !== getCommit);
    reordered.splice(reordered.indexOf(listStatuses), 0, getCommit);
    expect(precedence(reordered)).toContain(`${getCommit.id} > ${listStatuses.id}`);
    const commitFilesLast = registry.filter((op) => op !== listCommitFiles);
    commitFilesLast.splice(commitFilesLast.indexOf(getCommit) + 1, 0, listCommitFiles);
    expect(precedence(commitFilesLast)).toContain(`${getCommit.id} > ${listCommitFiles.id}`);
    const compareFilesLast = registry.filter((op) => op !== listCompareFiles);
    compareFilesLast.splice(compareFilesLast.indexOf(compareCommits) + 1, 0, listCompareFiles);
    expect(precedence(compareFilesLast)).toContain(`${compareCommits.id} > ${listCompareFiles.id}`);
  });

  it("marks a request body optional only when the operation accepts a request without one", () => {
    const paths = openApiDocument(registry, { version: "0.0.0" }).paths as Record<
      string,
      Record<string, { requestBody?: { required: boolean } }>
    >;
    const body = (path: string, method: string) => paths[path]?.[method]?.requestBody;
    expect(body("/repos/{owner}/{repo}/actions/runs/{run_id}/cancel", "post")?.required).toBe(
      false,
    );
    expect(body("/repos/{owner}/{repo}/actions/runs/{run_id}/rerun", "post")?.required).toBe(false);
    expect(body("/repos/{owner}/{repo}/issues", "post")?.required).toBe(true);
    expect(body("/repos/{owner}/{repo}", "patch")?.required).toBe(true);
    expect(body("/repos/{owner}/{repo}/issues/{issue_number}/assignees", "delete")?.required).toBe(
      true,
    );
    expect(
      body("/repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers", "post")?.required,
    ).toBe(true);
    expect(
      body("/repos/{owner}/{repo}/pulls/{pull_number}/requested_reviewers", "delete")?.required,
    ).toBe(true);
  });

  it("offers a description, optional and nullable, wherever a repository is created", () => {
    type Body = {
      requestBody?: {
        content: Record<
          string,
          { schema: { properties: Record<string, unknown>; required?: string[] } }
        >;
      };
    };
    const paths = openApiDocument(registry, { version: "0.0.0" }).paths as Record<
      string,
      Record<string, Body>
    >;
    for (const path of [
      "/user/repos",
      "/orgs/{org}/repos",
      "/repos/{template_owner}/{template_repo}/generate",
    ]) {
      const schema = paths[path]?.post?.requestBody?.content["application/json"]?.schema;
      expect([path, schema?.properties.description]).toEqual([
        path,
        {
          description: expect.stringContaining("at most 350 characters on one line"),
          anyOf: [{ type: "string", maxLength: 700 }, { type: "null" }],
        },
      ]);
      expect(schema?.required ?? []).not.toContain("description");
    }
  });

  it("publishes no pattern with Unicode property escapes, which not every client's regexes have", () => {
    const patterns: string[] = [];
    JSON.stringify(openApiDocument(registry, { version: "0.0.0" }), (key, value) => {
      if (key === "pattern" && typeof value === "string") patterns.push(value);
      return value;
    });
    expect(patterns.length).toBeGreaterThan(0);
    for (const pattern of patterns) expect(pattern).not.toMatch(/\\[pP]\{/);
  });

  it("lists whoami as an MCP tool with the same input schema as the operation", () => {
    const tools = mcpTools(registry);
    const tool = tools.find((t) => t.name === "whoami");
    expect(tool?.operationId).toBe("meta.whoami");
    const { $schema: _, ...expected } = z.toJSONSchema(whoami.input, { io: "input" });
    expect(tool?.inputSchema).toEqual(expected);
    expect(tool?.annotations.readOnlyHint).toBe(true);
    expect(tool?.outputSchema).toMatchObject({
      type: "object",
      required: expect.arrayContaining(["id", "type", "token"]),
    });
  });

  it("uses the AUTHENTICATED permission for whoami", () => {
    expect(whoami.permission).toBe(AUTHENTICATED);
  });

  it("names a permission from the table for every other operation", () => {
    // Facts about the caller or the instance, the caller's own feed, and issue search (each
    // repository's issues and pull requests by their own permissions), for any authenticated caller.
    const anyCaller = new Set([
      "meta.whoami",
      "meta.signing_keys.list",
      "feed.list",
      "feed.sync",
      "feed.ack",
      "feed.digest",
      "search.issues",
    ]);
    for (const op of registry) {
      if (anyCaller.has(op.id)) continue;
      expect(isPermission(op.permission), op.id).toBe(true);
    }
  });
});

describe("optional reading parameters", () => {
  it("leave a tree or contents request without them as it was, with no defaults filled in", () => {
    const repo = { owner: "o", repo: "r" };
    expect(getTree.input.parse({ ...repo, tree_sha: "main" })).toEqual({
      ...repo,
      tree_sha: "main",
    });
    expect(getContents.input.parse({ ...repo, path: "a.txt" })).toEqual({
      ...repo,
      path: "a.txt",
      per_page: 1000,
    });
  });
});

describe("MCP tool annotations", () => {
  it("call a tool idempotent only when calling it again changes nothing more", () => {
    const hints = Object.fromEntries(
      mcpTools(registry).map((t) => [t.operationId, t.annotations.idempotentHint]),
    );
    expect(hints["repos.create"]).toBe(false);
    expect(hints["repos.fork"]).toBe(false);
    expect(hints["repos.contents.put"]).toBe(false);
    expect(hints["repos.rulesets.update"]).toBe(false);
    expect(hints["repos.refs.create"]).toBe(false);
    expect(hints["repos.refs.delete"]).toBe(true);
    expect(hints["repos.delete"]).toBe(true);
    expect(hints["repos.get"]).toBe(true);
    for (const op of registry)
      if (op.mcp !== false && op.method === "POST" && !op.mcp.readOnly)
        expect(hints[op.id], op.id).toBe(false);
  });
  it("call a tool destructive when it sets, updates or removes, or says it may", () => {
    const hints = Object.fromEntries(
      mcpTools(registry).map((t) => [t.operationId, t.annotations.destructiveHint]),
    );
    expect(hints["repos.get"]).toBeUndefined();
    expect(hints["repos.create"]).toBe(false);
    expect(hints["repos.delete"]).toBe(true);
    expect(hints["repos.update"]).toBe(true);
    expect(hints["repos.contents.put"]).toBe(true);
    for (const id of [
      "repos.delete_many",
      "repos.transfer",
      "actions.runs.cancel",
      "actions.runs.force_cancel",
      "uploads.complete",
    ])
      expect([id, hints[id]]).toEqual([id, true]);
  });

  it("publish each tool's toolset and hints as reviewed", async () => {
    const hint = (value: boolean | undefined, name: string) =>
      value === undefined ? "-" : value ? name : `!${name}`;
    const rows = mcpTools(registry).map((t) =>
      [
        t.name,
        t.operationId,
        t.toolset,
        hint(t.annotations.readOnlyHint, "read"),
        hint(t.annotations.idempotentHint, "idempotent"),
        hint(t.annotations.destructiveHint, "destructive"),
      ].join("  "),
    );
    await expect(`${rows.join("\n")}\n`).toMatchFileSnapshot("./mcp-tools.txt");
  });
});

describe("MCP idempotency keys", () => {
  it("give every keyed write tool an optional idempotency_key, and no other tool one", () => {
    const byId = new Map<string, OperationDef>(registry.map((op) => [op.id, op]));
    let keyed = 0;
    for (const tool of mcpTools(registry)) {
      const op = byId.get(tool.operationId) as OperationDef;
      const properties = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
      const required = (tool.inputSchema.required ?? []) as string[];
      if (op.idempotency === "key") {
        keyed++;
        expect(properties.idempotency_key, op.id).toMatchObject({
          type: "string",
          pattern: IDEMPOTENCY_KEY.source,
        });
        expect(required, op.id).not.toContain("idempotency_key");
      } else expect(properties, op.id).not.toHaveProperty("idempotency_key");
    }
    expect(keyed).toBeGreaterThan(0);
  });

  it("take the key only for the claim: no operation's own input names one", () => {
    for (const op of registry)
      expect(Object.keys((op.input as z.ZodObject).shape), op.id).not.toContain("idempotency_key");
  });

  it("build a keyed tool's input once, and leave other inputs as they are", () => {
    const keyed = registry.find((op) => op.id === "actions.workflows.dispatch") as OperationDef;
    expect(mcpInput(keyed)).toBe(mcpInput(keyed));
    expect(mcpInput(whoami)).toBe(whoami.input);
    const input = mcpInput(keyed);
    expect(input.safeParse({ ...validDispatch, idempotency_key: "k-1" }).success).toBe(true);
    for (const bad of ["", "has space", "x".repeat(256), "é"])
      expect(input.safeParse({ ...validDispatch, idempotency_key: bad }).success, bad).toBe(false);
  });
});

const validDispatch = { owner: "o", repo: "r", workflow_id: "ci.yml", ref: "main" };
