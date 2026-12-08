import { AUTHENTICATED, defineOperation, type OperationDef, registry } from "@fyrden/api-contract";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AUTHZ_CLASSES, partition } from "./helpers/authz-classes.js";

// Every registry operation belongs to exactly one authorization class, and
// every class is tested by a named file. Requests are made by the class
// files, not here.

const testFiles = Object.keys(import.meta.glob("./authz.*.test.ts")).map((path) =>
  path.replace("./", ""),
);

function synthetic(overrides: Partial<OperationDef> & Pick<OperationDef, "id" | "path">) {
  const params = [...overrides.path.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1] as string);
  return defineOperation({
    method: "GET",
    summary: "A synthetic operation",
    input: z.object(Object.fromEntries(params.map((p) => [p, z.string()]))),
    output: z.object({}),
    permission: "members:read",
    principals: ["user"],
    rateLimit: "read",
    idempotency: "none",
    mcp: false,
    ...overrides,
  } as OperationDef);
}

describe("the authorization classes", () => {
  const result = partition(registry);

  it("hold every registry operation exactly once", () => {
    expect(result.unclassified).toEqual([]);
    expect(result.ambiguous).toEqual([]);
    const held = [...result.byClass.values()].flat();
    expect(held.sort()).toEqual(registry.map((op) => op.id).sort());
  });

  it("each name what they hold, where their cases are listed here", () => {
    expect(result.drift).toEqual([]);
  });

  it("are tested by files that exist", () => {
    for (const c of AUTHZ_CLASSES) expect(testFiles, c.name).toContain(c.coverage.tested);
  });
});

describe("a new operation", () => {
  it("in the organization class, without a case, is refused", () => {
    const op = synthetic({ id: "orgs.checked.get", path: "/orgs/{org}/checked" });
    expect(partition([...registry, op]).drift).toEqual([
      { name: "organization", unlisted: ["orgs.checked.get"], stale: [] },
    ]);
  });

  it("in the own account class, without a case, is refused", () => {
    const op = synthetic({ id: "users.checked.get", path: "/user/checked" });
    expect(partition([...registry, op]).drift).toEqual([
      { name: "own account", unlisted: ["users.checked.get"], stale: [] },
    ]);
  });

  it("matching two classes is refused", () => {
    const op = synthetic({
      id: "checked.get",
      path: "/repos/{owner}/{repo}/checked",
      permission: AUTHENTICATED,
    });
    expect(partition([...registry, op]).ambiguous).toEqual([
      { id: "checked.get", classes: ["repository, secondary", "authenticated only"] },
    ]);
  });

  it("matching no class is refused", () => {
    const op = synthetic({
      id: "admin.checked.get",
      path: "/admin/checked",
      permission: "instance:read",
    });
    const others = AUTHZ_CLASSES.filter((c) => c.name !== "instance");
    expect(partition([op], others).unclassified).toEqual(["admin.checked.get"]);
  });

  it("removed from the registry leaves its case stale", () => {
    const without = registry.filter((op) => op.id !== "meta.whoami");
    expect(partition(without).drift).toEqual([
      { name: "authenticated only", unlisted: [], stale: ["meta.whoami"] },
    ]);
  });
});
