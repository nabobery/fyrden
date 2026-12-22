import { env, exports } from "cloudflare:workers";
import { createClockBlockCache } from "@fyrden/adapters-cloudflare";
import { createLogger } from "@fyrden/adapters-cloudflare/obs";
import { uniqueId } from "@fyrden/testing";
import { beforeEach, describe, expect, it } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { writeRef } from "../src/do/repo/ref-writes.js";
import { RepoPush } from "../src/git/push/repo-push.js";
import { api, json, user } from "./helpers/api.js";
import { ORIGIN } from "./helpers/git-http.js";
import { principalWithToken, scopedToken } from "./helpers/principals.js";
import { inRepo } from "./helpers/repo-git.js";

type Who = Awaited<ReturnType<typeof user>>;

let owner: Who;
let path: string;
let main: string;
let repoId: string;

beforeEach(async () => {
  owner = await user();
  const repo = (
    await json<{ id: string; name: string }>(
      api("POST", "/user/repos", owner.token, { name: uniqueId("r") }),
    )
  ).body;
  repoId = repo.id;
  path = `/repos/${owner.handle}/${repo.name}`;
  const first = await json<{ commit: { sha: string } }>(
    api("POST", `${path}/file-commits`, owner.token, {
      message: "first",
      changes: [{ path: "a.txt", content: "a\n" }],
    }),
  );
  expect(first.status).toBe(201);
  main = first.body.commit.sha;
});

const createRef = (ref: string, sha = main, token = owner.token) =>
  json<{ ref?: string; object?: { type: string; sha: string }; code?: string }>(
    api("POST", `${path}/git/refs`, token, { ref, sha }),
  );

async function deleteRef(ref: string, token = owner.token, key = crypto.randomUUID()) {
  const res = await exports.default.fetch(`${ORIGIN}/api${path}/git/refs/${ref}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}`, "Idempotency-Key": key },
  });
  return {
    status: res.status,
    body: res.status === 204 ? null : await res.json<{ code: string }>(),
  };
}

const branchSha = async (name: string) => {
  const res = await json<{ commit?: { sha: string } }>(
    api("GET", `${path}/branches/${name}`, owner.token),
  );
  return res.status === 200 ? res.body.commit?.sha : res.status;
};

describe("creating a ref", () => {
  it("creates a branch and a tag at a commit the repository has", async () => {
    expect(await createRef("refs/heads/feature")).toEqual({
      status: 201,
      body: { ref: "refs/heads/feature", object: { type: "commit", sha: main } },
    });
    expect(await branchSha("feature")).toBe(main);
    expect((await createRef("refs/tags/v1")).status).toBe(201);
    const tags = await json<{ tags: { name: string; commit: { sha: string } }[] }>(
      api("GET", `${path}/tags`, owner.token),
    );
    expect(tags.body.tags).toEqual([
      expect.objectContaining({ name: "v1", commit: { sha: main } }),
    ]);
  });

  it("refuses an existing ref, a clashing name, an unknown commit and other names", async () => {
    expect((await createRef("refs/heads/main")).body.code).toBe("ref_exists");
    expect((await createRef("refs/heads/main/sub")).body.code).toBe("ref_conflict");
    expect((await createRef("refs/heads/feature", "b".repeat(40))).body.code).toBe(
      "commit_not_found",
    );
    for (const ref of [
      "refs/pull/1/head",
      "refs/notes/x",
      "heads/feature",
      "refs/heads/a..b",
      "refs/heads/x.lock",
      "refs/heads/",
    ])
      expect(await createRef(ref), ref).toMatchObject({
        status: 422,
        body: { code: "invalid_ref" },
      });
    expect((await createRef("refs/heads/x", "nope")).body.code).toBe("invalid_input");
    expect(await branchSha("main")).toBe(main);
  });

  it("replays the first answer to a request sent again with the same key", async () => {
    const send = () =>
      exports.default.fetch(`${ORIGIN}/api${path}/git/refs`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${owner.token}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "create-once",
        },
        body: JSON.stringify({ ref: "refs/heads/once", sha: main }),
      });
    const first = await send();
    const again = await send();
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(await again.json()).toEqual(await first.json());
    expect(await branchSha("once")).toBe(main);
  });
});

describe("deleting a ref", () => {
  it("deletes a branch and a tag, then answers ref_not_found", async () => {
    await createRef("refs/heads/feature");
    await createRef("refs/tags/v1");
    expect(await deleteRef("heads/feature")).toEqual({ status: 204, body: null });
    expect(await branchSha("feature")).toBe(404);
    expect(await deleteRef("heads/feature")).toMatchObject({
      status: 404,
      body: { code: "ref_not_found" },
    });
    expect((await deleteRef("tags/v1")).status).toBe(204);
    expect((await deleteRef("tags/v1")).body?.code).toBe("ref_not_found");
  });

  it("never deletes the default branch, and refuses other names", async () => {
    expect(await deleteRef("heads/main")).toMatchObject({
      status: 422,
      body: { code: "default_branch" },
    });
    expect(await branchSha("main")).toBe(main);
    expect((await deleteRef("main")).body?.code).toBe("invalid_ref");
    expect((await deleteRef("pull/1/head")).body?.code).toBe("invalid_ref");
  });

  it("replays a deletion sent again with the same key", async () => {
    await createRef("refs/heads/feature");
    expect((await deleteRef("heads/feature", owner.token, "delete-once")).status).toBe(204);
    expect((await deleteRef("heads/feature", owner.token, "delete-once")).status).toBe(204);
    expect((await deleteRef("heads/feature")).status).toBe(404);
  });
});

describe("rules, audit and access", () => {
  it("applies the repository's rulesets to creations and deletions", async () => {
    await createRef("refs/heads/stable");
    const made = await json(
      api("POST", `${path}/rulesets`, owner.token, {
        name: uniqueId("rs"),
        enforcement: "active",
        conditions: { ref_name: { include: ["refs/heads/stable", "refs/heads/locked/**"] } },
        rules: [{ type: "deletion" }, { type: "creation" }],
      }),
    );
    expect(made.status).toBe(201);
    expect(await deleteRef("heads/stable")).toMatchObject({
      status: 409,
      body: { code: "ruleset_violation" },
    });
    expect(await branchSha("stable")).toBe(main);
    expect(await createRef("refs/heads/locked/x")).toMatchObject({
      status: 409,
      body: { code: "ruleset_violation" },
    });
    expect(await branchSha("locked/x")).toBe(404);
  });

  it("records each change in the audit log as a push does", async () => {
    await createRef("refs/heads/feature");
    await deleteRef("heads/feature");
    const audit = await json<{ entries: { action: string; actor: { id: string } | null }[] }>(
      api("GET", `${path}/audit?action=refs.update`, owner.token),
    );
    expect(audit.body.entries).toHaveLength(3);
    for (const entry of audit.body.entries) expect(entry.actor?.id).toBe(owner.principalId);
  });

  it("needs contents:write on the repository", async () => {
    const reader = await scopedToken(owner.principalId, ["contents:read"], "pat");
    expect((await createRef("refs/heads/x", main, reader)).body.code).toBe("missing_permission");
    expect((await deleteRef("heads/main", reader)).body?.code).toBe("missing_permission");
    const stranger = await principalWithToken("user", "pat");
    expect((await createRef("refs/heads/x", main, stranger.token)).body.code).toBe(
      "repo_not_found",
    );
    expect((await deleteRef("heads/main", stranger.token)).body?.code).toBe("repo_not_found");
  });
});

/**
 * Writes `ref` (`sha` null deletes it) in the repository's object, running
 * `meanwhile` there once, right before the push's `before` step (its commit by default).
 */
async function raceRef(
  ref: string,
  sha: string | null,
  meanwhile: (object: RepoDO) => unknown,
  before: "status" | "finalize" = "finalize",
) {
  const token = await env.DIRECTORY.prepare("SELECT id FROM tokens WHERE principal_id = ?")
    .bind(owner.principalId)
    .first<{ id: string }>();
  return inRepo(env.REPO.getByName(repoId), async (object) => {
    const push = new RepoPush(object.git, object.git.context.metrics, createLogger({}));
    let ran = false;
    const racing = new Proxy(push, {
      get(target, property) {
        const value = Reflect.get(target, property);
        if (property !== before || ran)
          return typeof value === "function" ? value.bind(target) : value;
        return async (...args: unknown[]) => {
          ran = true;
          await meanwhile(object);
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    return writeRef(
      {
        git: object.git,
        push: racing,
        db: env.DIRECTORY,
        memoryBlocks: createClockBlockCache(),
        metrics: object.git.context.metrics,
        writerRole: async () => "admin" as const,
      },
      {
        principal: owner.principalId,
        tokenId: token?.id as string,
        repoId,
        ref,
        sha,
      },
    );
  });
}

describe("a ref changed while it is written", () => {
  it("keeps a branch made the default after its deletion was planned", async () => {
    await createRef("refs/heads/feature");
    const outcome = await raceRef("refs/heads/feature", null, (object) =>
      object.git.refStore.setHead("refs/heads/feature"),
    );
    expect(outcome).toMatchObject({ ok: false, status: 422, code: "default_branch" });
    expect(await branchSha("feature")).toBe(main);
  });

  it("keeps a branch made the default after the rules were checked, through the API", async () => {
    await createRef("refs/heads/feature");
    const made = await json(
      api("POST", `${path}/rulesets`, owner.token, {
        name: uniqueId("rs"),
        enforcement: "active",
        conditions: { ref_name: { include: ["refs/heads/stable"] } },
        rules: [{ type: "deletion" }],
      }),
    );
    expect(made.status).toBe(201);
    let ran = false;
    await inRepo(env.REPO.getByName(repoId), (r: RepoDO) => {
      r.pushRuleHooks = {
        afterChecked: async () => {
          r.pushRuleHooks = {};
          ran = true;
          r.git.refStore.setHead("refs/heads/feature");
        },
      };
    });
    expect(await deleteRef("heads/feature")).toMatchObject({
      status: 422,
      body: { code: "default_branch" },
    });
    expect(await inRepo(env.REPO.getByName(repoId), () => ran)).toBe(true);
    expect(await branchSha("feature")).toBe(main);
  });

  it("answers ref_moved for a branch that moved, ref_not_found for one deleted", async () => {
    await createRef("refs/heads/feature");
    const moved = await raceRef("refs/heads/feature", null, () =>
      json(
        api("POST", `${path}/file-commits`, owner.token, {
          branch: "feature",
          message: "move",
          changes: [{ path: "b.txt", content: "b\n" }],
        }),
      ),
    );
    expect(moved).toMatchObject({ ok: false, status: 409, code: "ref_moved" });
    expect(await branchSha("feature")).not.toBe(main);
    await createRef("refs/heads/gone");
    const gone = await raceRef("refs/heads/gone", null, () => deleteRef("heads/gone"));
    expect(gone).toMatchObject({ ok: false, status: 404, code: "ref_not_found" });
  });

  it("answers token_revoked for a token revoked before the commit", async () => {
    const outcome = await raceRef(
      "refs/heads/late",
      main,
      () =>
        env.DIRECTORY.prepare("UPDATE tokens SET revoked_at = ? WHERE principal_id = ?")
          .bind(Date.now(), owner.principalId)
          .run(),
      "status",
    );
    expect(outcome).toMatchObject({ ok: false, status: 403, code: "token_revoked" });
  });

  it("answers a rule refusing only at the commit with its reason, whatever the ruleset is named", async () => {
    const made = await json(
      api("POST", `${path}/rulesets`, owner.token, {
        // Named as a revoked token's refusal reads: the answer must not take it for one.
        name: "the token used for this push is no longer valid",
        enforcement: "active",
        conditions: { ref_name: { include: ["refs/heads/checked/**"] } },
        rules: [
          {
            type: "required_status_checks",
            parameters: { required_status_checks: [{ context: "ci/build" }] },
          },
        ],
      }),
    );
    expect(made.status).toBe(201);
    const refused = await createRef("refs/heads/checked/x");
    expect(refused).toMatchObject({ status: 422, body: { code: "write_refused" } });
    expect(JSON.stringify(refused.body)).toContain("ci/build");
    expect(await branchSha("checked/x")).toBe(404);
  });

  it("answers ref_exists and ref_conflict for refs created meanwhile", async () => {
    expect(
      await raceRef("refs/heads/twice", main, () => createRef("refs/heads/twice")),
    ).toMatchObject({ ok: false, status: 422, code: "ref_exists" });
    expect(
      await raceRef("refs/heads/nest/a", main, () => createRef("refs/heads/nest")),
    ).toMatchObject({ ok: false, status: 422, code: "ref_conflict" });
  });
});
