import { registry } from "@fyrden/api-contract";
import { beforeAll, describe, expect, it } from "vitest";
import { isInstanceOp } from "./helpers/authz-classes.js";
import type { Outcome } from "./helpers/authz-org-cases.js";
import { callOperation, handleOf, outcomeOf } from "./helpers/authz-requests.js";
import { principalWithToken } from "./helpers/principals.js";

// Every instance operation refuses a user who is not an instance
// administrator, whatever its token's rights, before reading its input.

const instanceOps = registry.filter(isInstanceOp);

let admin: { principalId: string; token: string };

beforeAll(async () => {
  admin = await principalWithToken("user", "pat", { admin: true });
});

/**
 * The reads among them, with an input and what an administrator gets: the
 * read model has no restore floor and no recovery in this file, so an
 * export and a recovery are refused after authorization, with their own codes,
 * as a restore's reads are for a repository that does not exist.
 */
const ADMIN_READS: Record<string, { input: Record<string, unknown>; expected: Outcome }> = {
  "admin.ci.data_key.get": { input: {}, expected: { status: 200 } },
  "admin.costs.get": {
    input: { month: "2099-01" },
    expected: { status: 422, code: "month_in_future" },
  },
  "admin.search.status": { input: {}, expected: { status: 200 } },
  "admin.read_model.recovery.get": { input: {}, expected: { status: 404, code: "not_found" } },
  "admin.read_model.export": {
    input: { generation: 1 },
    expected: { status: 409, code: "no_restore_floor" },
  },
  "admin.read_model.export_page": {
    input: { generation: 1 },
    expected: { status: 409, code: "no_restore_floor" },
  },
  "admin.restore.network_gc.status": {
    input: {},
    expected: { status: 404, code: "repo_not_found" },
  },
  "admin.restore.reconciliation": {
    input: { expected_epoch: 1 },
    expected: { status: 404, code: "repo_not_found" },
  },
};

function params(handle: string) {
  return {
    account: handle,
    id: "1",
    org: handle,
    username: handle,
    user_id: "usr_checked",
    repo_id: "rep_checked",
    network_id: "net_checked",
  };
}

describe("instance operations", () => {
  it.each(instanceOps.map((op) => [op.id, op] as const))(
    "%s refuses a user who is no instance administrator",
    async (_, op) => {
      const user = await principalWithToken("user", "pat");
      const res = await callOperation(op, user.token, params(handleOf(user.principalId)));
      const body = await res.json<{ code: string; detail: string }>();
      expect({ status: res.status, code: body.code }).toEqual({
        status: 403,
        code: "missing_permission",
      });
      // Refused by this operation, not by a route that happened to match the path.
      expect(body.detail).toContain(op.id);
    },
  );

  it("have an administrator's case for each read", () => {
    expect(
      instanceOps
        .filter((op) => op.method === "GET")
        .map((op) => op.id)
        .sort(),
    ).toEqual(Object.keys(ADMIN_READS).sort());
  });

  it.each(Object.entries(ADMIN_READS))(
    "%s answers an instance administrator past authorization",
    async (id, { input, expected }) => {
      const op = instanceOps.find((o) => o.id === id);
      if (!op) throw new Error(`${id} is no instance operation`);
      expect(
        await outcomeOf(
          await callOperation(op, admin.token, params(handleOf(admin.principalId)), input),
        ),
      ).toEqual(expected);
    },
  );
});
