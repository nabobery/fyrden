import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { beforeEach, describe, expect, inject, it, vi } from "vitest";
import { recordedAccount } from "../src/accounts/grants.js";
import { createApp } from "../src/app.js";
import type { RepoDO } from "../src/do/RepoDO.js";
import { ACL_POLICY } from "../src/do/repo/acl.js";
import type { CheckStart } from "../src/do/repo/checks.js";
import { jobCheckKey } from "../src/do/run/check-key.js";
import { agentFor } from "./helpers/agents.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { callTool } from "./helpers/mcp.js";
import { principalWithToken, scopedToken } from "./helpers/principals.js";
import { type PushTarget, postPush } from "./helpers/push.js";
import { pushBody, ZERO } from "./helpers/push-fixtures.js";
import { inRepo } from "./helpers/repo-git.js";
import { advance, finish, job, jobNamed, started, workflow } from "./helpers/runs.js";
import { countSql } from "./helpers/sql-stats.js";

const fx = inject("pushFixtures");

interface Status {
  number: number;
  state: string;
  draft: boolean;
  merged: boolean;
  base_ref: string;
  base_sha: string;
  head_ref: string;
  head_sha: string;
  head_ref_deleted: boolean;
  mergeability: { status: string; reason: string | null; stale: boolean };
  conflicts: { status: string; count: number | null; snapshot: string | null };
  reviews: {
    approvals: number;
    changes_requested: number;
    commented: number;
    allow_agent_approvals: boolean;
    required_approvals: number;
    require_last_push_approval: boolean;
    require_code_owner_review: boolean;
    satisfied: boolean | null;
    status: string;
  };
  threads: { unresolved: number; require_resolved: boolean; satisfied: boolean };
  rules: {
    require_up_to_date: boolean;
    up_to_date: boolean | null;
    require_signatures: boolean;
    allowed_methods: string[];
  };
  required_checks: {
    status: string;
    reason?: string;
    head_sha?: string;
    strict?: boolean;
    blocking?: boolean;
    stale?: boolean;
    checks: { context: string; state: string }[];
  };
  failing_jobs: {
    status: string;
    reason?: string;
    truncated?: boolean;
    jobs: Record<string, unknown>[];
  };
  code?: string;
}

let owner: Who;
let repo: { id: string; name: string };
let path: string;
let mainTip: string;
let head: string;

const stub = () => env.REPO.getByName(repo.id);

const commitOn = async (branch: string, changes: Record<string, unknown>[]) => {
  const made = await json<{ commit: { sha: string } }>(
    api("POST", `${path}/file-commits`, owner.token, { branch, message: "change", changes }),
  );
  expect(made.status).toBe(201);
  return made.body.commit.sha;
};

async function branchAt(name: string, sha: string, pack = fx.packEmpty) {
  const target: PushTarget = {
    repo: { id: repo.id, name: repo.name, stub: stub() },
    owner: {
      principalId: owner.principalId,
      token: await scopedToken(owner.principalId, [], "git"),
    },
    path: `/${owner.handle}/${repo.name}.git`,
  };
  const pushed = await postPush(
    target,
    pushBody([{ old: ZERO, new: sha, ref: `refs/heads/${name}` }], { pack }),
  );
  expect(pushed.report).toContain(`ok refs/heads/${name}\n`);
}

async function collaborator(): Promise<Who> {
  const who = await user();
  const set = await api("PUT", `${path}/collaborators/${who.handle}`, owner.token, {
    permission: "push",
  });
  expect(set.status).toBe(200);
  return who;
}

const open = async (body: Record<string, unknown> = {}) => {
  const opened = await json<{ number: number }>(
    api("POST", `${path}/pulls`, owner.token, {
      title: "Feature",
      head: "feature",
      base: "main",
      ...body,
    }),
  );
  expect(opened.status).toBe(201);
  return opened.body.number;
};

const status = (token = owner.token, number = 1) =>
  json<Status>(api("GET", `${path}/pulls/${number}/status`, token));
const read = async (token = owner.token) => {
  const got = await status(token);
  expect(got.status).toBe(200);
  return got.body;
};
const runJobs = () => inRepo(stub(), (r: RepoDO) => r.alarm());

const ruleset = async (rules: unknown[]) =>
  expect(
    (
      await api("POST", `${path}/rulesets`, owner.token, {
        name: uniqueId("rules"),
        enforcement: "active",
        conditions: { ref_name: { include: ["~DEFAULT_BRANCH"] } },
        rules,
      })
    ).status,
  ).toBe(201);
const setRole = (r: RepoDO, principal: string, role: string) =>
  r.git.context.storage.sql.exec(
    `UPDATE acl_snapshot SET roles = json_set(roles, '$."' || ? || '"', ?),
       version = version + 1`,
    principal,
    role,
  );
const roleDuringWalk = (principal: string, role: string) =>
  inRepo(stub(), (r: RepoDO) => {
    const graph = r.git.commitGraph;
    const original = graph.read.bind(graph);
    vi.spyOn(graph, "read").mockImplementationOnce((...args) => {
      setRole(r, principal, role);
      return original(...args);
    });
  });
const pullRule = (parameters: Record<string, unknown>) =>
  ruleset([{ type: "pull_request", parameters }]);

const submit = (token: string, event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT") =>
  json<{ code?: string }>(
    api("POST", `${path}/pulls/1/reviews`, token, {
      commit_id: head,
      event,
      ...(event !== "APPROVE" && { body: "Looked." }),
    }),
  );
const review = async (token: string, event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT") =>
  expect((await submit(token, event)).status).toBe(200);
const refusedOwnApproval = async (token: string) =>
  expect(await submit(token, "APPROVE")).toMatchObject({
    status: 422,
    body: { code: "own_pull_request" },
  });

beforeEach(async () => {
  owner = await user();
  repo = (
    await json<{ id: string; name: string }>(
      api("POST", "/user/repos", owner.token, { name: uniqueId("r") }),
    )
  ).body;
  path = `/repos/${owner.handle}/${repo.name}`;
  mainTip = await commitOn("main", [{ path: "a.txt", content: "one\ntwo\nthree\n" }]);
  await branchAt("feature", mainTip);
  head = await commitOn("feature", [{ path: "a.txt", content: "one\ntwo\nTHREE\n" }]);
});

describe("a pull request's status", () => {
  it("is keyed to the base tip and head, pending until mergeability is worked out", async () => {
    await open();
    expect(await read()).toEqual({
      number: 1,
      state: "open",
      draft: false,
      merged: false,
      base_ref: "main",
      base_sha: mainTip,
      head_ref: "feature",
      head_sha: head,
      head_ref_deleted: false,
      mergeability: { status: "pending", reason: "pending", stale: false },
      conflicts: { status: "pending", count: null, snapshot: null },
      reviews: {
        approvals: 0,
        changes_requested: 0,
        commented: 0,
        allow_agent_approvals: false,
        required_approvals: 0,
        require_last_push_approval: false,
        require_code_owner_review: false,
        satisfied: true,
        status: "ready",
      },
      threads: { unresolved: 0, require_resolved: false, satisfied: true },
      rules: {
        require_up_to_date: false,
        up_to_date: null,
        require_signatures: false,
        allowed_methods: ["merge", "squash", "rebase"],
      },
      required_checks: {
        status: "ready",
        head_sha: head,
        strict: false,
        blocking: false,
        stale: false,
        checks: [],
      },
      failing_jobs: { status: "ready", truncated: false, jobs: [] },
    });
    await runJobs();
    expect(await read()).toMatchObject({
      mergeability: { status: "clean", reason: null, stale: false },
      conflicts: { status: "none", count: 0, snapshot: null },
    });
  });

  it("writes nothing and asks for no mergeability work when read", async () => {
    await open();
    await runJobs();
    const counting = await inRepo(stub(), (r: RepoDO) => countSql(r.git.context.storage.sql));
    await read();
    const stats = await inRepo(stub(), () => counting.stop());
    expect(stats.written).toBe(0);
    mainTip = await commitOn("main", [{ path: "b.txt", content: "b\n" }]);
    await inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.sql.exec("DELETE FROM mergeability_jobs"),
    );
    expect((await read()).mergeability).toEqual({
      status: "pending",
      reason: "pending",
      stale: true,
    });
    const queued = await inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.sql.exec("SELECT pr_number FROM mergeability_jobs").toArray(),
    );
    expect(queued).toEqual([]);
  });

  it("refreshes only the access snapshot when it is cold", async () => {
    await open();
    const alice = await collaborator();
    await review(alice.token, "APPROVE");
    await runJobs();
    const cold = await inRepo(stub(), (r: RepoDO) => {
      const sql = r.git.context.storage.sql;
      const rows = sql.exec("UPDATE acl_snapshot SET pulled_at = 0").rowsWritten;
      return {
        rows,
        counting: countSql(
          sql,
          /^(?!\s*(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+acl_snapshot\b)/i,
        ),
      };
    });
    expect(cold.rows).toBe(1);
    let stats: { written: number };
    try {
      await read();
    } finally {
      stats = await inRepo(stub(), () => cold.counting.stop());
    }
    expect(stats.written).toBe(0);
    const pulled = await inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.sql
        .exec<{ at: number }>("SELECT pulled_at AS at FROM acl_snapshot")
        .one(),
    );
    expect(pulled.at).toBeGreaterThan(0);
  });

  it("skips pulling the access snapshot when the pull request has no reviews", async () => {
    await open();
    await runJobs();
    const cold = await inRepo(stub(), (r: RepoDO) => {
      const sql = r.git.context.storage.sql;
      const rows = sql.exec("UPDATE acl_snapshot SET pulled_at = 0").rowsWritten;
      return { rows, counting: countSql(sql) };
    });
    expect(cold.rows).toBe(1);
    let stats: { written: number };
    try {
      await read();
    } finally {
      stats = await inRepo(stub(), () => cold.counting.stop());
    }
    expect(stats.written).toBe(0);
    const pulled = await inRepo(stub(), (r: RepoDO) =>
      r.git.context.storage.sql
        .exec<{ at: number }>("SELECT pulled_at AS at FROM acl_snapshot")
        .one(),
    );
    expect(pulled.at).toBe(0);
  });

  it("uses a snapshot within readTtlMs on pullStatus without dropping reviewers, while stack landing still enforces writeWindowMs", async () => {
    const admin = await user(true);
    const orgLogin = uniqueId("org").slice(0, 39);
    const createdOrg = await json<{ id: string }>(
      api("POST", "/admin/organizations", admin.token, { login: orgLogin, admin: owner.handle }),
    );
    expect(createdOrg.status).toBe(201);
    const orgId = createdOrg.body.id;

    const alice = await user();
    const bob = await user();
    for (const member of [alice, bob]) {
      expect(
        (
          await api("PUT", `/orgs/${orgLogin}/memberships/${member.handle}`, owner.token, {
            role: "admin",
          })
        ).status,
      ).toBe(200);
    }

    const orgRepo = await json<{ id: string; name: string }>(
      api("POST", `/orgs/${orgLogin}/repos`, owner.token, { name: uniqueId("org-r") }),
    );
    expect(orgRepo.status).toBe(201);
    const orgStub = env.REPO.getByName(orgRepo.body.id);
    const orgPath = `/repos/${orgLogin}/${orgRepo.body.name}`;

    const commitOrg = async (branch: string, changes: Record<string, unknown>[]) => {
      const made = await json<{ commit: { sha: string } }>(
        api("POST", `${orgPath}/file-commits`, owner.token, {
          branch,
          message: "change",
          changes,
        }),
      );
      expect(made.status).toBe(201);
      return made.body.commit.sha;
    };
    const baseTip = await commitOrg("main", [{ path: "a.txt", content: "one\n" }]);
    const pushTarget: PushTarget = {
      repo: { id: orgRepo.body.id, name: orgRepo.body.name, stub: orgStub },
      owner: {
        principalId: owner.principalId,
        token: await scopedToken(owner.principalId, [], "git"),
      },
      path: `/${orgLogin}/${orgRepo.body.name}.git`,
    };
    const pushed = await postPush(
      pushTarget,
      pushBody([{ old: ZERO, new: baseTip, ref: "refs/heads/feature" }], { pack: fx.packEmpty }),
    );
    expect(pushed.report).toContain("ok refs/heads/feature\n");
    const prHead = await commitOrg("feature", [{ path: "a.txt", content: "two\n" }]);

    expect(
      (
        await api("POST", `${orgPath}/pulls`, owner.token, {
          title: "Org feature",
          head: "feature",
          base: "main",
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await api("POST", `${orgPath}/rulesets`, owner.token, {
          name: uniqueId("org-rules"),
          enforcement: "active",
          conditions: { ref_name: { include: ["~DEFAULT_BRANCH"] } },
          rules: [{ type: "pull_request", parameters: { required_approving_review_count: 1 } }],
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await api("POST", `${orgPath}/pulls/1/reviews`, alice.token, {
          commit_id: prHead,
          event: "APPROVE",
        })
      ).status,
    ).toBe(200);
    await inRepo(orgStub, (r: RepoDO) => r.alarm());

    const agedToReadWindow = Date.now() - (ACL_POLICY.writeWindowMs + 10_000);
    await runInDurableObject(orgStub, (_: RepoDO, state) => {
      state.storage.sql.exec("UPDATE acl_snapshot SET pulled_at = ?", agedToReadWindow);
    });
    const readPulledAt = () =>
      runInDurableObject(
        orgStub,
        (_: RepoDO, state) =>
          state.storage.sql.exec<{ at: number }>("SELECT pulled_at AS at FROM acl_snapshot").one()
            .at,
      );

    const statusWithinReadTtl = await json<Status>(
      api("GET", `${orgPath}/pulls/1/status`, owner.token),
    );
    expect(statusWithinReadTtl.status).toBe(200);
    expect(statusWithinReadTtl.body.mergeability.status).toBe("clean");
    expect(statusWithinReadTtl.body.reviews).toMatchObject({ approvals: 1, satisfied: true });
    expect(await readPulledAt()).toBe(agedToReadWindow);

    await env.ORG.getByName(orgId).removeMember(
      { principalId: owner.principalId },
      alice.principalId,
      [],
    );

    const cachedStatus = await json<Status>(api("GET", `${orgPath}/pulls/1/status`, owner.token));
    expect(cachedStatus.status).toBe(200);
    expect(cachedStatus.body.reviews).toMatchObject({ approvals: 1, satisfied: true });
    expect(await readPulledAt()).toBe(agedToReadWindow);

    const dryRun = await json<{ readiness: { layers: { status: string }[] } }>(
      api("POST", `${orgPath}/pulls/1/stack/land`, owner.token, {
        merge_method: "merge",
        dry_run: true,
      }),
    );
    expect(dryRun.status).toBe(200);
    expect(await readPulledAt()).toBeGreaterThan(agedToReadWindow);
    expect(dryRun.body.readiness.layers[0]?.status).toBe("waiting");
    expect(
      (await json<Status>(api("GET", `${orgPath}/pulls/1/status`, owner.token))).body.reviews,
    ).toMatchObject({ approvals: 0, satisfied: false });

    expect(
      (
        await api("POST", `${orgPath}/pulls/1/reviews`, bob.token, {
          commit_id: prHead,
          event: "APPROVE",
        })
      ).status,
    ).toBe(200);
    expect(
      (await json<Status>(api("GET", `${orgPath}/pulls/1/status`, owner.token))).body.reviews,
    ).toMatchObject({ approvals: 1, satisfied: true });

    await env.ORG.getByName(orgId).removeMember(
      { principalId: owner.principalId },
      bob.principalId,
      [],
    );
    const expiredReadTtl = Date.now() - (ACL_POLICY.readTtlMs + 1_000);
    await runInDurableObject(orgStub, (_: RepoDO, state) => {
      state.storage.sql.exec("UPDATE acl_snapshot SET pulled_at = ?", expiredReadTtl);
    });
    const refreshedStatus = await json<Status>(
      api("GET", `${orgPath}/pulls/1/status`, owner.token),
    );
    expect(refreshedStatus.status).toBe(200);
    expect(await readPulledAt()).toBeGreaterThan(expiredReadTtl);
    expect(refreshedStatus.body.reviews).toMatchObject({ approvals: 0, satisfied: false });
  });

  it("is stale when the base moves, then dirty with the conflict snapshot of the new pair", async () => {
    await open();
    await runJobs();
    const moved = await commitOn("main", [{ path: "a.txt", content: "one\ntwo\n3\n" }]);
    expect(await read()).toMatchObject({
      base_sha: moved,
      head_sha: head,
      mergeability: { status: "pending", reason: "pending", stale: true },
      conflicts: { status: "pending", count: null, snapshot: null },
    });
    await runJobs();
    expect(await read()).toMatchObject({
      base_sha: moved,
      mergeability: { status: "dirty", reason: null, stale: false },
      conflicts: { status: "conflicts", count: null, snapshot: moved + head },
    });
  });

  it("is dirty with no conflict snapshot when the head shares no history with the base", async () => {
    await branchAt("unrelated", fx.c2, fx.packC2);
    await open({ head: "unrelated" });
    await runJobs();
    expect(await read()).toMatchObject({
      head_sha: fx.c2,
      mergeability: { status: "dirty", reason: null, stale: false },
      conflicts: { status: "unavailable", count: null, snapshot: null },
    });
  });

  it("shows a draft as draft, with its conflicts still worked out", async () => {
    await open({ draft: true });
    await runJobs();
    expect(await read()).toMatchObject({
      draft: true,
      mergeability: { status: "draft", reason: null, stale: false },
      conflicts: { status: "none", count: 0 },
    });
  });

  it("shows a merged pull request closed, keyed to the base it merged into", async () => {
    await open();
    await runJobs();
    const merged = await json<{ sha: string }>(api("PUT", `${path}/pulls/1/merge`, owner.token));
    expect(merged.status).toBe(200);
    const pull = await json<{ base: { sha: string } }>(api("GET", `${path}/pulls/1`, owner.token));
    expect(await read()).toMatchObject({
      state: "closed",
      merged: true,
      base_sha: pull.body.base.sha,
      head_sha: head,
      mergeability: { status: "closed", reason: null, stale: false },
      conflicts: { status: "closed", count: null, snapshot: null },
    });
  });

  it("shows a closed pull request closed and not merged", async () => {
    await open();
    expect((await api("PATCH", `${path}/pulls/1`, owner.token, { state: "closed" })).status).toBe(
      200,
    );
    expect(await read()).toMatchObject({
      state: "closed",
      merged: false,
      mergeability: { status: "closed" },
      conflicts: { status: "closed" },
    });
  });
});

describe("a pull request's status reviews", () => {
  it("counts approvals, requests for changes and comments, judged by the rules", async () => {
    await open();
    await pullRule({ required_approving_review_count: 2 });
    const [alice, bob, carol] = [await collaborator(), await collaborator(), await collaborator()];
    await review(alice.token, "APPROVE");
    await review(bob.token, "REQUEST_CHANGES");
    await review(carol.token, "COMMENT");
    expect((await read()).reviews).toEqual({
      approvals: 1,
      changes_requested: 1,
      commented: 1,
      allow_agent_approvals: false,
      required_approvals: 2,
      require_last_push_approval: false,
      require_code_owner_review: false,
      satisfied: false,
      status: "ready",
    });
    await review(bob.token, "APPROVE");
    expect((await read()).reviews).toMatchObject({
      approvals: 2,
      changes_requested: 0,
      satisfied: true,
    });
  });

  it("reads its reviews again when an approver loses write while the head is walked", async () => {
    await open();
    await pullRule({ required_approving_review_count: 1 });
    await ruleset([{ type: "require_up_to_date" }]);
    const alice = await collaborator();
    await review(alice.token, "APPROVE");
    expect((await read()).reviews).toMatchObject({ approvals: 1, satisfied: true });
    await roleDuringWalk(alice.principalId, "read");
    try {
      expect((await read()).reviews).toMatchObject({
        approvals: 0,
        satisfied: false,
        status: "ready",
      });
    } finally {
      await inRepo(stub(), () => vi.restoreAllMocks());
    }
  });

  it("reads its reviews again when an approver gains write while the head is walked", async () => {
    await open();
    await pullRule({ required_approving_review_count: 1 });
    await ruleset([{ type: "require_up_to_date" }]);
    const alice = await collaborator();
    await review(alice.token, "APPROVE");
    await inRepo(stub(), (r: RepoDO) => setRole(r, alice.principalId, "read"));
    expect((await read()).reviews).toMatchObject({ approvals: 0, satisfied: false });
    await roleDuringWalk(alice.principalId, "write");
    try {
      expect((await read()).reviews).toMatchObject({
        approvals: 1,
        satisfied: true,
        status: "ready",
      });
    } finally {
      await inRepo(stub(), () => vi.restoreAllMocks());
    }
  });

  it("counts a request for changes any rule counts, and the fewest approvals any counts", async () => {
    await open();
    await pullRule({ required_approving_review_count: 1, dismiss_stale_reviews_on_push: true });
    await pullRule({ required_approving_review_count: 0 });
    const [alice, bob, carol] = [await collaborator(), await collaborator(), await collaborator()];
    await review(alice.token, "REQUEST_CHANGES");
    await review(carol.token, "APPROVE");
    head = await commitOn("feature", [{ path: "c.txt", content: "c\n" }]);
    await review(bob.token, "APPROVE");
    expect((await read()).reviews).toMatchObject({
      approvals: 1,
      changes_requested: 1,
      required_approvals: 1,
      satisfied: false,
    });
  });

  it("counts an agent's approval only when the rules let agents approve, never the author's own", async () => {
    await open();
    await pullRule({ required_approving_review_count: 1 });
    const alice = await collaborator();
    const hers = await agentFor(alice, ["pull_requests:write", "contents:read"]);
    const own = await agentFor(owner, ["pull_requests:write", "contents:read"]);
    await refusedOwnApproval(own.delegated);
    await review(hers.delegated, "APPROVE");
    expect((await read()).reviews).toMatchObject({
      approvals: 0,
      allow_agent_approvals: false,
      satisfied: false,
    });
    await pullRule({ required_approving_review_count: 1, allow_agent_approvals: true });
    expect((await read()).reviews).toMatchObject({ approvals: 0, allow_agent_approvals: false });
  });

  it("counts an agent's approval for its user when every rule lets agents approve", async () => {
    await open();
    await pullRule({ required_approving_review_count: 1, allow_agent_approvals: true });
    const alice = await collaborator();
    const hers = await agentFor(alice, ["pull_requests:write", "contents:read"]);
    const own = await agentFor(owner, ["pull_requests:write", "contents:read"]);
    await refusedOwnApproval(own.delegated);
    expect((await read()).reviews).toMatchObject({ approvals: 0, satisfied: false });
    await review(hers.delegated, "APPROVE");
    expect((await read()).reviews).toMatchObject({
      approvals: 1,
      allow_agent_approvals: true,
      satisfied: true,
    });
  });

  it("leaves a code owners' review to the merge, judging only the approvals here", async () => {
    await open();
    await pullRule({ require_code_owner_review: true, required_approving_review_count: 0 });
    expect((await read()).reviews).toMatchObject({
      require_code_owner_review: true,
      satisfied: null,
      status: "pending",
    });
    await pullRule({ require_code_owner_review: true, require_last_push_approval: true });
    expect((await read()).reviews).toMatchObject({
      require_code_owner_review: true,
      require_last_push_approval: true,
      satisfied: false,
      status: "pending",
    });
  });
});

describe("a pull request's status threads and rules", () => {
  it("counts unresolved threads, satisfied unless the rules ask them resolved", async () => {
    await open();
    const made = await json<{ id: number }>(
      api("POST", `${path}/pulls/1/comments`, owner.token, {
        body: "Look here.",
        commit_id: head,
        path: "a.txt",
        line: 2,
      }),
    );
    expect(made.status).toBe(201);
    expect((await read()).threads).toEqual({
      unresolved: 1,
      require_resolved: false,
      satisfied: true,
    });
    await pullRule({ required_review_thread_resolution: true });
    expect((await read()).threads).toEqual({
      unresolved: 1,
      require_resolved: true,
      satisfied: false,
    });
  });

  it("names what the base branch's rulesets ask, and whether the head is up to date", async () => {
    await open();
    await ruleset([
      { type: "require_up_to_date" },
      { type: "required_signatures" },
      { type: "pull_request", parameters: { allowed_merge_methods: ["squash", "rebase"] } },
    ]);
    await pullRule({ allowed_merge_methods: ["squash"] });
    expect((await read()).rules).toEqual({
      require_up_to_date: true,
      up_to_date: true,
      require_signatures: true,
      allowed_methods: ["squash"],
    });
  });

  it("reads whether the head contains the base tip only when a rule asks, within a bound", async () => {
    await open();
    await commitOn("main", [{ path: "b.txt", content: "b\n" }]);
    expect((await read()).rules).toMatchObject({ require_up_to_date: false, up_to_date: null });
    await ruleset([
      {
        type: "required_status_checks",
        parameters: { required_status_checks: [{ context: "ci/build" }] },
      },
    ]);
    expect((await read()).rules).toMatchObject({ require_up_to_date: true, up_to_date: false });
  });
});

describe("a pull request's status by permission", () => {
  let runId: string;

  beforeEach(async () => {
    await open();
    await ruleset([
      {
        type: "required_status_checks",
        parameters: { required_status_checks: [{ context: "ci/secret-gate" }] },
      },
    ]);
    expect(
      (
        await api("POST", `${path}/statuses/${head}`, owner.token, {
          state: "failure",
          context: "ci/secret-gate",
          target_url: "https://ci.example/secret",
        })
      ).status,
    ).toBe(201);
    runId = await started(
      { owner, repo, path, sha: head },
      workflow([job("hidden-build"), job("hidden-lint")].join("\n")),
      { ref: "refs/heads/feature" },
    );
    await advance(runId, 2_000);
    await finish(runId, "hidden-build", "failure");
    await finish(runId, "hidden-lint");
    await advance(runId, 2_000);
  });

  const scoped = (scopes: string[]) => scopedToken(owner.principalId, scopes);

  it("shows neither checks nor jobs to pull_requests:read alone", async () => {
    const got = await read(await scoped(["pull_requests:read"]));
    expect(got.required_checks).toEqual({
      status: "unavailable",
      reason: "missing_permission",
      checks: [],
    });
    expect(got.failing_jobs).toEqual({
      status: "unavailable",
      reason: "missing_permission",
      jobs: [],
    });
    const text = JSON.stringify(got);
    for (const hidden of ["secret", "hidden", runId]) expect(text).not.toContain(hidden);
  });

  it("shows required checks with statuses:read, and still no CI jobs", async () => {
    const got = await read(await scoped(["pull_requests:read", "statuses:read"]));
    expect(got.required_checks).toMatchObject({
      status: "failing",
      head_sha: head,
      strict: true,
      blocking: true,
      stale: false,
      checks: [{ context: "ci/secret-gate", state: "failing" }],
    });
    expect(got.failing_jobs).toEqual({
      status: "unavailable",
      reason: "missing_permission",
      jobs: [],
    });
    const text = JSON.stringify(got);
    for (const hidden of ["hidden", runId]) expect(text).not.toContain(hidden);
  });

  it("shows failing CI jobs with actions:read, never their logs, and still no checks", async () => {
    const got = await read(await scoped(["pull_requests:read", "actions:read"]));
    const failed = await jobNamed(runId, "hidden-build");
    expect(got.failing_jobs).toEqual({
      status: "ready",
      truncated: false,
      jobs: [
        {
          run_id: runId,
          job_id: failed.jobId,
          name: "hidden-build",
          status: "completed",
          conclusion: "failure",
          details_url: null,
        },
      ],
    });
    expect(got.required_checks).toEqual({
      status: "unavailable",
      reason: "missing_permission",
      checks: [],
    });
    const text = JSON.stringify(got);
    expect(text).not.toContain("secret");
    expect(text).not.toMatch(/"(logs?|log_tail|tail|output|steps)":/);
  });

  it("shows both with all three", async () => {
    const got = await read(await scoped(["pull_requests:read", "statuses:read", "actions:read"]));
    expect(got.required_checks.status).toBe("failing");
    expect(got.failing_jobs.jobs.map((j) => j.name)).toEqual(["hidden-build"]);
  });

  it("is refused without pull_requests:read, and answers a missing repository or pull request as pulls.get does", async () => {
    expect(await status(await scoped(["statuses:read", "actions:read"]))).toMatchObject({
      status: 403,
      body: { code: "missing_permission" },
    });
    const stranger = await principalWithToken("user", "pat");
    expect(await status(stranger.token)).toMatchObject({
      status: 404,
      body: { code: "repo_not_found" },
    });
    expect(await status(owner.token, 9)).toMatchObject({
      status: 404,
      body: { code: "pull_not_found" },
    });
  });

  it("is the get_pull_request_status tool over MCP", async () => {
    const answer = await callTool(await scoped(["pull_requests:read"]), "get_pull_request_status", {
      owner: owner.handle,
      repo: repo.name,
      pull_number: 1,
    });
    expect(answer.isError).toBe(false);
    expect(answer.structured).toMatchObject({
      number: 1,
      head_sha: head,
      required_checks: { status: "unavailable", reason: "missing_permission" },
      failing_jobs: { status: "unavailable", reason: "missing_permission" },
    });
  });

  it("lists at most 50 failing jobs, read in the repository with no call to a run", async () => {
    const names = Array.from({ length: 60 }, (_, i) => `many-${String(i).padStart(2, "0")}`);
    const startedChecks = await inRepo(stub(), (r: RepoDO) =>
      r.startCheckAttempts(
        head,
        names.map((name, i): CheckStart => ({ name, startKey: jobCheckKey(runId, 1, 1_000 + i) })),
      ),
    );
    const updates = await stub().recordCheckUpdates(
      startedChecks.map((s, i) => {
        if (!s.ok) throw new Error("check not started");
        return {
          sha: head,
          name: names[i] as string,
          attempt: s.attempt,
          status: "completed" as const,
          conclusion: "failure" as const,
        };
      }),
    );
    expect(updates.every((u) => u === "applied")).toBe(true);
    const runs = vi.spyOn(env.RUN, "getByName");
    try {
      const token = await scoped(["pull_requests:read", "actions:read"]);
      // The spy sees the Worker's calls to runs: reading a run makes one.
      expect((await api("GET", `${path}/actions/runs/${runId}`, token)).status).toBe(200);
      expect(runs.mock.calls.length).toBeGreaterThan(0);
      runs.mockClear();
      const got = await read(token);
      expect(runs.mock.calls.length).toBe(0);
      expect(got.failing_jobs.truncated).toBe(true);
      expect(got.failing_jobs.jobs).toHaveLength(50);
      expect(got.failing_jobs.jobs[0]).toMatchObject({ name: "hidden-build", run_id: runId });
      expect(got.failing_jobs.jobs[1]).toMatchObject({ name: "many-00", job_id: 1_000 });
    } finally {
      runs.mockRestore();
    }
  });

  it("derives required_checks and failing_jobs permissions without extra roleOf calls, and denies public readers without a repository role", async () => {
    const fetchWithSpy = async (
      reqPath: string,
      headers: Record<string, string>,
      overrides: Record<string, unknown> = {},
    ) => {
      const calls: string[] = [];
      const realRepo = env.REPO;
      const repoProxy = new Proxy(realRepo, {
        get(target, prop, receiver) {
          if (prop === "getByName") {
            return (id: string) => {
              const realStub = target.getByName(id);
              return new Proxy(realStub, {
                get(sTarget, sProp) {
                  if (sProp === "then") return undefined;
                  const value = Reflect.get(sTarget, sProp, sTarget);
                  if (typeof value === "function") {
                    return (...args: unknown[]) => {
                      calls.push(String(sProp));
                      return Reflect.apply(value, sTarget, args);
                    };
                  }
                  return value;
                },
              });
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const ctx = createExecutionContext();
      const res = await createApp().fetch(
        new Request(`https://fyrden.test/api${reqPath}`, { headers }),
        { ...env, ...overrides, REPO: repoProxy } as Env,
        ctx,
      );
      const body = (await res.json()) as Status;
      await waitOnExecutionContext(ctx);
      return { status: res.status, body, calls };
    };

    const allToken = await scoped(["pull_requests:read", "statuses:read", "actions:read"]);
    const authed = await fetchWithSpy(`${path}/pulls/1/status`, {
      Authorization: `Bearer ${allToken}`,
    });
    expect(authed.status).toBe(200);
    expect(authed.body.required_checks.status).toBe("failing");
    expect(authed.body.failing_jobs.jobs.map((j) => j.name)).toEqual(["hidden-build"]);
    expect(authed.calls.filter((m) => m === "roleOf")).toEqual([]);

    expect(
      (await api("PUT", `${path}/visibility`, owner.token, { visibility: "public" })).status,
    ).toBe(200);

    const expectDeniedSections = (body: Status) => {
      expect(body.required_checks).toEqual({
        status: "unavailable",
        reason: "missing_permission",
        checks: [],
      });
      expect(body.failing_jobs).toEqual({
        status: "unavailable",
        reason: "missing_permission",
        jobs: [],
      });
    };

    const anon = await fetchWithSpy(
      `${path}/pulls/1/status`,
      { "CF-Connecting-IP": `198.51.100.${Math.floor(Math.random() * 200) + 1}` },
      { FYRDEN_ANONYMOUS_READS: "on" },
    );
    expect(anon.status).toBe(200);
    expectDeniedSections(anon.body);

    const stranger = await user();
    const strangerRes = await fetchWithSpy(`${path}/pulls/1/status`, {
      Authorization: `Bearer ${stranger.token}`,
    });
    expect(strangerRes.status).toBe(200);
    expectDeniedSections(strangerRes.body);

    const agentWithNoRoleOwner = await agentFor(stranger, [
      "pull_requests:read",
      "statuses:read",
      "actions:read",
    ]);
    const account = await recordedAccount(env, { id: owner.principalId, handle: owner.handle });
    const granted = await account.setCollaborator(
      { principalId: owner.principalId },
      repo.id,
      { id: agentWithNoRoleOwner.id, handle: agentWithNoRoleOwner.handle },
      "write",
    );
    if (!granted.ok) throw new Error(granted.error);
    await stub().invalidateAcl(owner.principalId, granted.epochGen, granted.version);
    const agentRoleOnly = await fetchWithSpy(`${path}/pulls/1/status`, {
      Authorization: `Bearer ${agentWithNoRoleOwner.own}`,
    });
    expect(agentRoleOnly.status).toBe(200);
    expectDeniedSections(agentRoleOnly.body);

    const collab = await collaborator();
    const noRoleAgent = await agentFor(collab, [
      "pull_requests:read",
      "statuses:read",
      "actions:read",
    ]);
    const ownerRoleOnly = await fetchWithSpy(`${path}/pulls/1/status`, {
      Authorization: `Bearer ${noRoleAgent.own}`,
    });
    expect(ownerRoleOnly.status).toBe(200);
    expectDeniedSections(ownerRoleOnly.body);

    const grantedBoth = await account.setCollaborator(
      { principalId: owner.principalId },
      repo.id,
      { id: noRoleAgent.id, handle: noRoleAgent.handle },
      "write",
    );
    if (!grantedBoth.ok) throw new Error(grantedBoth.error);
    await stub().invalidateAcl(owner.principalId, grantedBoth.epochGen, grantedBoth.version);
    const bothRoles = await fetchWithSpy(`${path}/pulls/1/status`, {
      Authorization: `Bearer ${noRoleAgent.own}`,
    });
    expect(bothRoles.status).toBe(200);
    expect(bothRoles.body.required_checks.status).toBe("failing");
    expect(bothRoles.body.failing_jobs.jobs.map((j) => j.name)).toEqual(["hidden-build"]);
    expect(bothRoles.calls.filter((m) => m === "roleOf")).toEqual([]);
  });
});
