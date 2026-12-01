import { env } from "cloudflare:workers";
import type { RepoRole } from "@fyrden/domain";
import { oidToHex } from "@fyrden/git-core";
import { uniqueId } from "@fyrden/testing";
import { describe, expect, inject, it } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { ACL_POLICY } from "../src/do/repo/acl.js";
import { RULESETS_CHANGED } from "../src/git/push/repo-push.js";
import { api, json, user } from "./helpers/api.js";
import { scopedToken } from "./helpers/principals.js";
import { type PushTarget, postPush } from "./helpers/push.js";
import { pushBody, ZERO } from "./helpers/push-fixtures.js";
import { inRepo } from "./helpers/repo-git.js";

const fx = inject("pushFixtures");

async function fixture() {
  const admin = await user(true);
  const owner = await user();
  const login = uniqueId("pushacl").slice(0, 39);
  const org = await json<{ id: string }>(
    api("POST", "/admin/organizations", admin.token, { login, admin: owner.handle }),
  );
  expect(org.status).toBe(201);
  const created = await json<{ id: string; name: string }>(
    api("POST", `/orgs/${login}/repos`, owner.token, { name: uniqueId("repo") }),
  );
  expect(created.status).toBe(201);
  const stub = env.REPO.getByName(created.body.id);
  const target: PushTarget = {
    repo: { ...created.body, stub },
    owner: {
      principalId: owner.principalId,
      token: await scopedToken(owner.principalId, [], "git"),
    },
    path: `/${login}/${created.body.name}.git`,
  };
  const first = await postPush(
    target,
    pushBody([{ old: ZERO, new: fx.c2, ref: "refs/heads/main" }], { pack: fx.packC2 }),
  );
  expect(first.report).toContain("ok refs/heads/main\n");
  return { target, owner, orgId: org.body.id, path: `/repos/${login}/${created.body.name}` };
}

function afterChecked(target: PushTarget, action: (repo: RepoDO) => void | Promise<void>) {
  return inRepo(target.repo.stub, (repo) => {
    repo.pushRuleHooks = {
      afterChecked: async () => {
        repo.pushRuleHooks = {};
        await action(repo);
      },
    };
  });
}

function expireSnapshot(repo: RepoDO) {
  repo.git.context.storage.sql.exec(
    "UPDATE acl_snapshot SET pulled_at = ?",
    repo.git.context.now() - ACL_POLICY.writeWindowMs,
  );
}

function push(target: PushTarget, atomic = false) {
  return postPush(
    target,
    pushBody([{ old: fx.c2, new: fx.c3, ref: "refs/heads/main" }], {
      pack: fx.packC3ThinOnC2,
      ...(atomic && {
        caps: ["report-status-v2", "side-band-64k", "quiet", "object-format=sha1", "atomic"],
      }),
    }),
  );
}

describe("a push crossing the ACL write window", () => {
  it.each([false, true])(
    "refreshes access before an owner's push commits, atomic=%s",
    async (atomic) => {
      const { target, owner } = await fixture();
      await afterChecked(target, (repo) => {
        expect(repo.acl.allows(owner.principalId, "admin")).toBe(true);
        expireSnapshot(repo);
        expect(repo.acl.allows(owner.principalId, "write")).toBe(false);
      });
      const result = await push(target, atomic);
      expect(result.report.join("")).toBe("unpack ok\nok refs/heads/main\n0000");
      await expectTip(target, fx.c3);
    },
  );

  it("refreshes access before a collaborator's push commits", async () => {
    const { target, owner, path } = await fixture();
    const writer = await user();
    expect(
      (
        await api("PUT", `${path}/collaborators/${writer.handle}`, owner.token, {
          permission: "push",
        })
      ).status,
    ).toBe(200);
    const writing = {
      ...target,
      owner: {
        principalId: writer.principalId,
        token: await scopedToken(writer.principalId, [], "git"),
      },
    };
    await afterChecked(writing, expireSnapshot);
    const result = await push(writing);
    expect(result.status, new TextDecoder().decode(result.bytes)).toBe(200);
    expect(result.report).toContain("ok refs/heads/main\n");
    await expectTip(writing, fx.c3);
  });

  it.each(["write", "read"] as const)(
    "refuses a real role change from admin to %s",
    async (role) => {
      const { target, owner, orgId, path } = await fixture();
      const writer = await user();
      const changeRole = (role: RepoRole) =>
        env.ORG.getByName(orgId).setCollaborator(
          { principalId: owner.principalId },
          target.repo.id,
          { id: writer.principalId, handle: writer.handle },
          role,
        );
      expect(
        (
          await api("PUT", `${path}/collaborators/${writer.handle}`, owner.token, {
            permission: "admin",
          })
        ).status,
      ).toBe(200);
      const writing = {
        ...target,
        owner: {
          principalId: writer.principalId,
          token: await scopedToken(writer.principalId, [], "git"),
        },
      };
      await afterChecked(writing, async (repo) => {
        expect(repo.acl.allows(writer.principalId, "admin")).toBe(true);
        expect(await changeRole(role)).toMatchObject({ ok: true });
        expireSnapshot(repo);
      });
      const result = await push(writing);
      expect(result.status, new TextDecoder().decode(result.bytes)).toBe(200);
      expect(result.report.join("")).toContain(`ng refs/heads/main ${RULESETS_CHANGED}\n`);
      await expectTip(writing, fx.c2);
    },
  );

  it("fails closed when an expired snapshot cannot be refreshed", async () => {
    const { target } = await fixture();
    await afterChecked(target, (repo) => {
      expireSnapshot(repo);
      repo.pullAcl = () => Promise.reject(new Error("account unavailable"));
    });
    const result = await push(target);
    expect(result.report.join("")).toContain(`ng refs/heads/main ${RULESETS_CHANGED}\n`);
    await expectTip(target, fx.c2);
  });

  it("refuses a ruleset edit even when refreshing access", async () => {
    const { target } = await fixture();
    await afterChecked(target, (repo) => {
      repo.rulesetStore.create(
        {
          name: uniqueId("rules"),
          target: "branch",
          enforcement: "active",
          conditions: { ref_name: { include: ["~ALL"], exclude: [] } },
          rules: [{ type: "update" }],
          bypass_actors: [],
        },
        null,
      );
      expireSnapshot(repo);
    });
    expect((await push(target)).report.join("")).toContain(
      `ng refs/heads/main ${RULESETS_CHANGED}\n`,
    );
    await expectTip(target, fx.c2);
  });

  it("refuses a HEAD change even when refreshing access", async () => {
    const { target } = await fixture();
    await afterChecked(target, (repo) => {
      repo.git.refStore.setHead("refs/heads/release");
      expireSnapshot(repo);
    });
    expect((await push(target)).report.join("")).toContain(
      `ng refs/heads/main ${RULESETS_CHANGED}\n`,
    );
    await expectTip(target, fx.c2);
  });
});

async function expectTip(target: PushTarget, sha: string) {
  const tip = await inRepo(target.repo.stub, (repo) => {
    const oid = repo.git.refStore.readRefsSync().refs.get("refs/heads/main");
    return oid && oidToHex(oid);
  });
  expect(tip).toBe(sha);
}
