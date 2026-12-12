import { registry } from "@fyrden/api-contract";
import { uniqueId } from "@fyrden/testing";
import { beforeAll, describe, expect, it } from "vitest";
import { isOrgOp } from "./helpers/authz-classes.js";
import { ORG_CASES } from "./helpers/authz-org-cases.js";
import { callOperation, handleOf, outcomeOf } from "./helpers/authz-requests.js";
import { principalWithToken } from "./helpers/principals.js";

// Every organization operation answers a user who is not a member as if the
// organization did not exist, and its owner as the case table says (which
// shows the request reached the operation).

const orgOps = registry.filter(isOrgOp);

let admin: { principalId: string; token: string };

beforeAll(async () => {
  admin = await principalWithToken("user", "pat", { admin: true });
});

/** A new organization whose only owner is a new user. */
async function ownedOrg() {
  const owner = await principalWithToken("user", "pat");
  const login = uniqueId("org").slice(0, 39);
  const create = registry.find((op) => op.id === "admin.orgs.create");
  if (!create) throw new Error("admin.orgs.create is not in the registry");
  const res = await callOperation(
    create,
    admin.token,
    {},
    {
      login,
      admin: handleOf(owner.principalId),
    },
  );
  expect(res.status).toBe(201);
  return { owner, login };
}

function params(org: string, username: string) {
  return {
    org,
    username,
    owner: org,
    repo: "checked",
    team_slug: "checked",
    secret_name: "CHECKED",
    name: "CHECKED",
    runner_id: "1",
    repository_id: "repo_checked",
    export_id: "01J0000000000000000000CHEC",
  };
}

describe("organization operations", () => {
  it("have a case for each of them", () => {
    expect(orgOps.map((op) => op.id).sort()).toEqual(Object.keys(ORG_CASES).sort());
  });

  it.each(orgOps.map((op) => [op.id, op] as const))(
    "%s answers a user who is not a member as if the organization did not exist",
    async (_, op) => {
      const { owner, login } = await ownedOrg();
      const stranger = await principalWithToken("user", "pat");
      const input = ORG_CASES[op.id]?.input ?? {};
      // The same request for both: only the credential differs.
      const path = params(login, handleOf(owner.principalId));
      expect(await outcomeOf(await callOperation(op, stranger.token, path, input))).toEqual({
        status: 404,
        code: "org_not_found",
      });
      expect(await outcomeOf(await callOperation(op, owner.token, path, input))).toEqual(
        ORG_CASES[op.id]?.expected,
      );
    },
  );
});
