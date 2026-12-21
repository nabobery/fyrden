// The read model's maintenance: pausing its writers (the directory's barrier
// to the next generation, then the read model's, paused once no older lease is
// live) and resuming them; expired leases reaped; and, while the deployment's
// maintenance switch is on, ordinary work held back: API writes refused,
// queue messages put back for later, the crons and jobs that write the read
// model skipped.

import {
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  getQueueResult,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { registry } from "@fyrden/api-contract";
import { type DomainEvent, eventEnvelope, secureRandomBytes } from "@fyrden/domain";
import { ed25519FromSeed, ed25519PublicKeyBlob } from "@fyrden/git-core";
import { uniqueId } from "@fyrden/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { runMaintenance } from "../src/cron/maintenance.js";
import type { OrgDO } from "../src/do/OrgDO.js";
import worker from "../src/index.js";
import { SESSION_COOKIE } from "../src/oauth/session.js";
import { applyEnvelope, EVENTS_QUEUE } from "../src/queues/events-consumer.js";
import { ReadModelRefused, ReadModelWriter } from "../src/read-model/executor.js";
import {
  barrierHooks,
  MAINTENANCE_RESEND_DELAY_SECONDS,
  pauseReadModel,
  reapExpiredLeases,
  resumeReadModel,
} from "../src/read-model/maintenance.js";
import { agentFor } from "./helpers/agents.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { basic, ORIGIN } from "./helpers/git-http.js";
import { testSession } from "./helpers/oauth.js";
import { leftAs, runningAgain } from "./helpers/read-model.js";
import { call, newOrg, registerRunner } from "./helpers/runners.js";

const org = env.ORG_READ;
const MAINTENANCE = { FYRDEN_READ_MODEL_MAINTENANCE: "on" };

const barriers = async () => ({
  directory: await env.DIRECTORY.prepare(
    "SELECT phase, generation FROM read_model_barriers WHERE shard = 'default'",
  ).first(),
  org: await org.prepare("SELECT phase, generation FROM read_model_barrier WHERE id = 1").first(),
});

const epochRow = (source: string) =>
  org
    .prepare("INSERT INTO consumer_epochs (source_id, epoch_gen, updated_at) VALUES (?, 1, 0)")
    .bind(source);

/** An env whose read model throws on any use: work that must not touch it. */
const untouchable = (overrides: object = {}) =>
  ({
    ...env,
    ...MAINTENANCE,
    ORG_READ: new Proxy(env.ORG_READ, {
      get() {
        throw new Error("the read model was used");
      },
    }),
    ...overrides,
  }) as Env;

/** The Worker's queue handler, with the context its results are read through. */
const consume = worker.queue as unknown as (
  batch: MessageBatch,
  env: Env,
  ctx: ExecutionContext,
) => Promise<void>;

/** The generation each test starts at (running): generations only go up. */
let g = 0;
beforeEach(async () => {
  await runningAgain(env);
  g =
    (
      await env.DIRECTORY.prepare(
        "SELECT generation FROM read_model_barriers WHERE shard = 'default'",
      ).first<{ generation: number }>()
    )?.generation ?? 0;
});

describe("pausing the read model's writers", () => {
  it("moves both barriers to the next generation, waits for older live leases, then resumes", async () => {
    const held = new ReadModelWriter(env, "default");
    await held.acquire();
    expect(await pauseReadModel(env, "default")).toMatchObject({
      phase: "pausing",
      generation: g + 1,
      live: 1,
      until: held.lease?.until,
    });
    expect(await barriers()).toEqual({
      directory: { phase: "pausing", generation: g + 1 },
      org: { phase: "pausing", generation: g + 1 },
    });
    // The held writer's batch is refused (its generation is over); no new lease is taken.
    const source = uniqueId("held");
    await expect(held.write([epochRow(source)])).rejects.toBeInstanceOf(ReadModelRefused);
    await expect(new ReadModelWriter(env, "default").write([epochRow(source)])).rejects.toThrow(
      ReadModelRefused,
    );
    // Again while it is live: still pausing; once it is released, paused.
    expect(await pauseReadModel(env, "default")).toMatchObject({ phase: "pausing", live: 1 });
    await held.release();
    expect(await pauseReadModel(env, "default")).toEqual({
      phase: "paused",
      generation: g + 1,
      live: 0,
      until: null,
    });
    expect(await barriers()).toEqual({
      directory: { phase: "paused", generation: g + 1 },
      org: { phase: "paused", generation: g + 1 },
    });
    // Paused stays paused, at the same generation.
    expect(await pauseReadModel(env, "default")).toMatchObject({
      phase: "paused",
      generation: g + 1,
    });
    expect(await resumeReadModel(env, "default")).toEqual({ phase: "running", generation: g + 1 });
    expect(await barriers()).toEqual({
      directory: { phase: "running", generation: g + 1 },
      org: { phase: "running", generation: g + 1 },
    });
    const writer = new ReadModelWriter(env, "default");
    await writer.write([epochRow(source)]);
    await writer.release();
    expect(
      await org
        .prepare("SELECT epoch_gen FROM consumer_epochs WHERE source_id = ?")
        .bind(source)
        .first(),
    ).toEqual({ epoch_gen: 1 });
  });

  it("counts a lease taken before the pause, and grants none after it", async () => {
    const before = new ReadModelWriter(env, "default");
    await before.acquire();
    await pauseReadModel(env, "default");
    const after = new ReadModelWriter(env, "default");
    await expect(after.acquire()).rejects.toBeInstanceOf(ReadModelRefused);
    expect(await pauseReadModel(env, "default")).toMatchObject({ live: 1 });
    await before.release();
    expect(await pauseReadModel(env, "default")).toMatchObject({ phase: "paused" });
  });

  it("never lowers the read model's generation when it resumes", async () => {
    // The read model ahead of the directory (as after a restore of the directory).
    await leftAs(
      env,
      { phase: "paused", generation: g + 1 },
      { phase: "paused", generation: g + 4 },
    );
    expect(await resumeReadModel(env, "default")).toEqual({
      phase: "running",
      generation: g + 4,
    });
    expect(await barriers()).toEqual({
      directory: { phase: "running", generation: g + 4 },
      org: { phase: "running", generation: g + 4 },
    });
  });

  it("pauses past a read model ahead of the directory", async () => {
    await leftAs(env, { phase: "running", generation: g }, { phase: "running", generation: g + 4 });
    expect(await pauseReadModel(env, "default")).toMatchObject({
      phase: "paused",
      generation: g + 5,
    });
    expect(await barriers()).toEqual({
      directory: { phase: "paused", generation: g + 5 },
      org: { phase: "paused", generation: g + 5 },
    });
  });

  it("refuses while the barrier is recovering, and leaves a running one as it is on resume", async () => {
    expect(await resumeReadModel(env, "default")).toEqual({ phase: "running", generation: g });
    await env.DIRECTORY.prepare(
      "UPDATE read_model_barriers SET phase = 'recovering' WHERE shard = 'default'",
    ).run();
    await expect(pauseReadModel(env, "default")).rejects.toThrow("recovering");
  });
});

describe("pausing and resuming at once", () => {
  afterEach(() => {
    delete barrierHooks.beforeChange;
    delete barrierHooks.afterPausing;
  });

  it("leaves a resume that comes before a pause's last change standing, and the pause says so", async () => {
    barrierHooks.beforeChange = async (step) => {
      if (step !== "pause") return;
      delete barrierHooks.beforeChange;
      await resumeReadModel(env, "default");
    };
    expect(await pauseReadModel(env, "default")).toMatchObject({
      phase: "running",
      generation: g + 1,
    });
    expect(await barriers()).toEqual({
      directory: { phase: "running", generation: g + 1 },
      org: { phase: "running", generation: g + 1 },
    });
  });

  it("leaves a resume that comes right after a pause's first change standing, and the pause says so", async () => {
    barrierHooks.afterPausing = async () => {
      delete barrierHooks.afterPausing;
      await resumeReadModel(env, "default");
    };
    expect(await pauseReadModel(env, "default")).toMatchObject({
      phase: "running",
      generation: g + 1,
    });
    expect(await barriers()).toEqual({
      directory: { phase: "running", generation: g + 1 },
      org: { phase: "running", generation: g + 1 },
    });
  });

  it("leaves a newer pause standing when a resume decided before it changes the barriers", async () => {
    await pauseReadModel(env, "default");
    await pauseReadModel(env, "default");
    barrierHooks.beforeChange = async (step) => {
      if (step !== "resume") return;
      delete barrierHooks.beforeChange;
      // Another resume, and a newer pause, between this one's look and its changes.
      await resumeReadModel(env, "default");
      await pauseReadModel(env, "default");
      await pauseReadModel(env, "default");
    };
    expect(await resumeReadModel(env, "default")).toEqual({ phase: "paused", generation: g + 2 });
    expect(await barriers()).toEqual({
      directory: { phase: "paused", generation: g + 2 },
      org: { phase: "paused", generation: g + 2 },
    });
  });
});

describe("a pause or a resume interrupted between its two changes", () => {
  /** The directory's barrier and the read model's as an interrupted step left them. */
  const left = (directory: string, local: string, generation = g + 1) =>
    leftAs(env, { phase: directory, generation }, { phase: local, generation });

  afterEach(() => {
    delete barrierHooks.beforeChange;
    delete barrierHooks.afterPausing;
  });

  it("is finished by the next pause, at its generation", async () => {
    await left("paused", "pausing");
    expect(await pauseReadModel(env, "default")).toMatchObject({
      phase: "paused",
      generation: g + 1,
    });
    expect(await barriers()).toEqual({
      directory: { phase: "paused", generation: g + 1 },
      org: { phase: "paused", generation: g + 1 },
    });
  });

  it("is fenced off by the next pause when it was a resume, or finished by the next resume", async () => {
    await left("paused", "running");
    expect(await pauseReadModel(env, "default")).toMatchObject({
      phase: "paused",
      generation: g + 2,
    });
    expect(await barriers()).toEqual({
      directory: { phase: "paused", generation: g + 2 },
      org: { phase: "paused", generation: g + 2 },
    });
    await left("paused", "running", g + 3);
    expect(await resumeReadModel(env, "default")).toEqual({ phase: "running", generation: g + 3 });
    expect(await barriers()).toEqual({
      directory: { phase: "running", generation: g + 3 },
      org: { phase: "running", generation: g + 3 },
    });
  });

  it("opens no lease admission when a pause finishes between a resume's look and its changes", async () => {
    await left("paused", "pausing");
    barrierHooks.beforeChange = async (step) => {
      if (step !== "resume") return;
      delete barrierHooks.beforeChange;
      await pauseReadModel(env, "default");
    };
    expect(await resumeReadModel(env, "default")).toEqual({ phase: "paused", generation: g + 1 });
    expect(await barriers()).toEqual({
      directory: { phase: "paused", generation: g + 1 },
      org: { phase: "paused", generation: g + 1 },
    });
  });
});

describe("expired leases", () => {
  it("are reaped, and live ones kept", async () => {
    const live = new ReadModelWriter(env, "default");
    await live.acquire();
    const lost = new ReadModelWriter(env, "default");
    await lost.acquire();
    await env.DIRECTORY.prepare("UPDATE read_model_writers SET until = 1 WHERE lease_id = ?")
      .bind(lost.lease?.id)
      .run();
    expect(await reapExpiredLeases(env)).toBe(1);
    const left = await env.DIRECTORY.prepare("SELECT lease_id FROM read_model_writers").all();
    expect(left.results).toEqual([{ lease_id: live.lease?.id }]);
    await live.release();
  });
});

interface Revocation {
  readonly path: string;
  readonly by: Who;
  readonly headers?: Record<string, string>;
  readonly auditAction: string;
  readonly target: string;
  /** 1 while what the operation takes away is still held, 0 once it is gone. */
  readonly remaining: () => Promise<number>;
}

const directoryCount = (countSql: string, bound: string) => () =>
  env.DIRECTORY.prepare(countSql).bind(bound).first<number>("count(*)") as Promise<number>;

const writeRole = (repoId: string, principalId: string, ownerId: string) => async () => {
  const role = await env.REPO.getByName(repoId).roleOf(principalId, "write", ownerId);
  return role === "write" || role === "maintain" || role === "admin" ? 1 : 0;
};

const ok = async (response: Promise<Response>) => {
  const answered = await response;
  expect(answered.status, await answered.clone().text()).toBeLessThan(300);
  return answered;
};

async function teamWriter(by: Who) {
  const { id, login } = await newOrg(by);
  const member = await user();
  await ok(api("PUT", `/orgs/${login}/memberships/${member.handle}`, by.token, {}));
  const repo = await (
    await ok(api("POST", `/orgs/${login}/repos`, by.token, { name: uniqueId("r") }))
  ).json<{ id: string; name: string }>();
  const team = await (
    await ok(api("POST", `/orgs/${login}/teams`, by.token, { name: uniqueId("team") }))
  ).json<{ slug: string }>();
  await ok(
    api("PUT", `/orgs/${login}/teams/${team.slug}/repos/${login}/${repo.name}`, by.token, {
      permission: "push",
    }),
  );
  await ok(
    api("PUT", `/orgs/${login}/teams/${team.slug}/memberships/${member.handle}`, by.token, {}),
  );
  return {
    id,
    login,
    member,
    team: team.slug,
    remaining: writeRole(repo.id, member.principalId, id),
  };
}

const REVOCATIONS: Record<string, () => Promise<Revocation>> = {
  "users.passkeys.delete": async () => {
    const by = await user();
    const { cookie } = await testSession(by.principalId);
    const target = crypto.randomUUID();
    await env.DIRECTORY.prepare(
      `INSERT INTO passkeys (id, user_id, public_key, alg, created_at)
       VALUES (?, ?, '{"kty":"EC"}', -7, 1)`,
    )
      .bind(target, by.principalId)
      .run();
    return {
      path: `/user/passkeys/${target}`,
      by,
      headers: {
        Cookie: `${SESSION_COOKIE}=${cookie}`,
        "X-Fyrden-Session": "1",
        Origin: ORIGIN,
      },
      auditAction: "passkey.remove",
      target,
      remaining: directoryCount("SELECT count(*) FROM passkeys WHERE id = ?", target),
    };
  },
  "users.tokens.revoke": async () => {
    const by = await user();
    const { body } = await json<{ id: string }>(
      api("POST", "/user/tokens", by.token, { scopes: ["metadata:read"] }),
    );
    return {
      path: `/user/tokens/${body.id}`,
      by,
      auditAction: "token.revoke",
      target: body.id,
      remaining: directoryCount(
        "SELECT count(*) FROM tokens WHERE id = ? AND revoked_at IS NULL",
        body.id,
      ),
    };
  },
  "agents.tokens.revoke": async () => {
    const by = await user();
    const { handle } = await agentFor(by, ["metadata:read"]);
    const { body } = await json<{ id: string }>(
      api("POST", `/agents/${handle}/tokens`, by.token, {}),
    );
    return {
      path: `/agents/${handle}/tokens/${body.id}`,
      by,
      auditAction: "token.revoke",
      target: body.id,
      remaining: directoryCount(
        "SELECT count(*) FROM tokens WHERE id = ? AND revoked_at IS NULL",
        body.id,
      ),
    };
  },
  "agents.disable": async () => {
    const by = await user();
    const { id, handle } = await agentFor(by, ["metadata:read"]);
    return {
      path: `/agents/${handle}`,
      by,
      auditAction: "agent.disable",
      target: id,
      remaining: directoryCount(
        "SELECT count(*) FROM principals WHERE id = ? AND disabled_at IS NULL",
        id,
      ),
    };
  },
  "grants.revoke": async () => {
    const by = await user();
    const { grantId } = await agentFor(by, ["metadata:read"]);
    return {
      path: `/grants/${grantId}`,
      by,
      auditAction: "grant.revoke",
      target: grantId,
      remaining: directoryCount(
        "SELECT count(*) FROM grants WHERE id = ? AND revoked_at IS NULL",
        grantId,
      ),
    };
  },
  "users.ssh_signing_keys.delete": async () => {
    const by = await user();
    const pair = await ed25519FromSeed(secureRandomBytes(32));
    const blob = btoa(String.fromCharCode(...ed25519PublicKeyBlob(pair.publicKey)));
    const { body } = await json<{ id: string }>(
      api("POST", "/user/ssh_signing_keys", by.token, { title: "k", key: `ssh-ed25519 ${blob}` }),
    );
    return {
      path: `/user/ssh_signing_keys/${body.id}`,
      by,
      auditAction: "ssh_signing_key.delete",
      target: body.id,
      remaining: directoryCount("SELECT count(*) FROM ssh_signing_keys WHERE id = ?", body.id),
    };
  },
  "orgs.runners.delete": async () => {
    const by = await user();
    const { login } = await newOrg(by);
    const { id } = await registerRunner(login, by);
    return {
      path: `/orgs/${login}/actions/runners/${id}`,
      by,
      auditAction: "ci.runner.delete",
      target: String(id),
      remaining: directoryCount(
        "SELECT count(*) FROM ci_runners WHERE id = CAST(? AS INTEGER) AND revoked_at IS NULL",
        String(id),
      ),
    };
  },
  "orgs.runners.registration_tokens.cancel": async () => {
    const by = await user();
    const { id, login } = await newOrg(by);
    const path = `/orgs/${login}/actions/runners/registration-token`;
    const minted = await call(`/api${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${by.token}`, "Idempotency-Key": crypto.randomUUID() },
    });
    expect(minted.status).toBe(201);
    return {
      path,
      by,
      auditAction: "ci.runner.registration.cancel",
      target: id,
      remaining: directoryCount(
        "SELECT count(*) FROM ci_runner_registrations WHERE account_id = ? AND consumed_at IS NULL",
        id,
      ),
    };
  },
  "repos.collaborators.remove": async () => {
    const by = await user();
    const member = await user();
    const repo = await (
      await ok(api("POST", "/user/repos", by.token, { name: uniqueId("r") }))
    ).json<{ id: string; full_name: string }>();
    const path = `/repos/${repo.full_name}/collaborators/${member.handle}`;
    await ok(api("PUT", path, by.token, { permission: "push" }));
    return {
      path,
      by,
      auditAction: "repo.collaborator.remove",
      target: by.principalId,
      remaining: writeRole(repo.id, member.principalId, by.principalId),
    };
  },
  "orgs.teams.memberships.remove": async () => {
    const by = await user();
    const { id, login, member, team, remaining } = await teamWriter(by);
    return {
      path: `/orgs/${login}/teams/${team}/memberships/${member.handle}`,
      by,
      auditAction: "org.team.member.remove",
      target: id,
      remaining,
    };
  },
  "orgs.memberships.remove": async () => {
    const by = await user();
    const { id, login, member, remaining } = await teamWriter(by);
    return {
      path: `/orgs/${login}/memberships/${member.handle}`,
      by,
      auditAction: "org.member.remove",
      target: id,
      remaining,
    };
  },
  "admin.users.suspend": async () => {
    const target = await user();
    return {
      path: `/users/${target.handle}/suspended`,
      by: await user(true),
      auditAction: "user.suspend",
      target: target.principalId,
      remaining: directoryCount(
        "SELECT count(*) FROM principals WHERE id = ? AND lifecycle = 'active'",
        target.principalId,
      ),
    };
  },
};

describe("revocations while the read model's maintenance is on", () => {
  it("are the only writes let through, besides the maintenance's own", () => {
    const allowed = registry.filter((op) => op.duringMaintenance).map((op) => op.id);
    expect(allowed.filter((id) => !id.startsWith("admin.read_model.")).sort()).toEqual(
      Object.keys(REVOCATIONS).sort(),
    );
  });

  it.each(Object.entries(REVOCATIONS))(
    "%s works without the read model",
    async (id, revocation) => {
      const { path, by, headers, auditAction, target, remaining: held } = await revocation();
      expect(await held()).toBe(1);
      const ctx = createExecutionContext();
      const response = await createApp().fetch(
        new Request(`${ORIGIN}/api${path}`, {
          method: registry.find((op) => op.id === id)?.method as string,
          headers: {
            ...(headers ?? { Authorization: `Bearer ${by.token}` }),
            "Idempotency-Key": crypto.randomUUID(),
          },
        }),
        untouchable(),
        ctx,
      );
      await waitOnExecutionContext(ctx);
      expect(response.ok, await response.text()).toBe(true);
      expect(await held()).toBe(0);
      const { results } = await env.DIRECTORY.prepare(
        "SELECT actor_id FROM audit_log WHERE action = ? AND target_id = ?",
      )
        .bind(auditAction, target)
        .all();
      expect(results).toEqual([{ actor_id: by.principalId }]);
    },
  );
});

describe("a removal while the read model's maintenance is on", () => {
  it("takes the access away at once, on the API and in git; its access.revoked event waits for the end", async () => {
    const [owner, admin, first, second] = [await user(), await user(), await user(), await user()];
    const repo = await (
      await ok(api("POST", "/user/repos", owner.token, { name: uniqueId("r") }))
    ).json<{ id: string; full_name: string }>();
    const collaborators = `/repos/${repo.full_name}/collaborators`;
    await ok(api("PUT", `${collaborators}/${admin.handle}`, owner.token, { permission: "admin" }));
    for (const who of [first, second])
      await ok(api("PUT", `${collaborators}/${who.handle}`, owner.token, { permission: "pull" }));
    const send = async (request: Request, maintenance: boolean) => {
      const ctx = createExecutionContext();
      const response = await createApp().fetch(request, maintenance ? untouchable() : env, ctx);
      await waitOnExecutionContext(ctx);
      return response;
    };
    const remove = (by: Who, who: Who) =>
      send(
        new Request(`${ORIGIN}/api${collaborators}/${who.handle}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${by.token}`, "Idempotency-Key": crypto.randomUUID() },
        }),
        true,
      );
    const fetchDiscovery = (by: Who) =>
      send(
        new Request(`${ORIGIN}/${repo.full_name}.git/info/refs?service=git-upload-pack`, {
          headers: { Authorization: basic(by.token), "Git-Protocol": "version=2" },
        }),
        true,
      );
    const pushProbe = (by: Who) =>
      send(
        new Request(`${ORIGIN}/${repo.full_name}.git/git-receive-pack`, {
          method: "POST",
          headers: {
            Authorization: basic(by.token),
            "Content-Type": "application/x-git-receive-pack-request",
            "Content-Length": "4",
          },
          body: "0000",
        }),
        false,
      );
    expect((await remove(admin, first)).status).toBe(200);
    expect((await fetchDiscovery(admin)).status).toBe(200);
    expect((await pushProbe(admin)).status).toBe(200);

    expect((await remove(owner, admin)).status).toBe(200);
    const refused = await remove(admin, second);
    expect(refused.status).toBe(404);
    expect(await refused.json()).toMatchObject({ code: "repo_not_found" });
    expect((await fetchDiscovery(admin)).status).toBe(404);
    expect((await fetchDiscovery(owner)).status).toBe(200);
    expect((await pushProbe(admin)).status).toBe(404);
    expect((await pushProbe(owner)).status).toBe(200);

    const revoked = (
      await runInDurableObject(env.ORG.getByName(owner.principalId), (_: OrgDO, state) =>
        state.storage.sql
          .exec<{ event: string }>("SELECT event FROM outbox ORDER BY source_seq")
          .toArray()
          .map((row) => JSON.parse(row.event) as DomainEvent),
      )
    ).filter((event) =>
      (event.data as { principals?: string[] }).principals?.includes(admin.principalId),
    );
    expect(revoked).toMatchObject([
      { type: "access.revoked", data: { principals: [admin.principalId], repos: [repo.id] } },
    ]);
    const envelope = eventEnvelope(owner.principalId, revoked);
    const resent: unknown[] = [];
    const batch = createMessageBatch(EVENTS_QUEUE, [
      { id: "m1", timestamp: new Date(), attempts: 1, body: envelope },
    ]);
    const ctx = createExecutionContext();
    await consume(
      batch,
      untouchable({ EVENTS: { send: async (body: unknown) => void resent.push(body) } }),
      ctx,
    );
    expect((await getQueueResult(batch, ctx)).explicitAcks).toEqual(["m1"]);
    expect(resent).toEqual([envelope]);
    expect(await applyEnvelope(env, envelope)).toBe("applied");
  });
});

describe("the read model's maintenance switch", () => {
  it("refuses API writes, and still serves reads", async () => {
    const who = await user();
    const call = async (method: string, path: string, body?: unknown) => {
      const ctx = createExecutionContext();
      const response = await createApp().fetch(
        new Request(`${ORIGIN}/api${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${who.token}`,
            ...(body !== undefined && { "Content-Type": "application/json" }),
          },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        }),
        { ...env, ...MAINTENANCE },
        ctx,
      );
      await waitOnExecutionContext(ctx);
      return response;
    };
    for (const [path, body] of [
      ["/user/repos", { name: uniqueId("held") }],
      ["/user/tokens", { scopes: ["metadata:read"] }],
    ] as const) {
      const write = await call("POST", path, body);
      expect(write.status).toBe(503);
      expect(write.headers.get("Retry-After")).toBe("300");
      expect(await write.json()).toMatchObject({ code: "read_model_maintenance" });
    }
    expect((await call("GET", "/user")).status).toBe(200);
  });

  it("refuses deleting a user (suspending one stops them meanwhile)", async () => {
    const [admin, target] = [await user(true), await user()];
    const ctx = createExecutionContext();
    const response = await createApp().fetch(
      new Request(`${ORIGIN}/api/admin/users/${target.handle}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${admin.token}`, "Idempotency-Key": crypto.randomUUID() },
      }),
      untouchable(),
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "read_model_maintenance" });
    expect(
      await env.DIRECTORY.prepare(
        `SELECT p.lifecycle, (SELECT count(*) FROM user_deletions WHERE user_id = p.id) AS jobs
         FROM principals p WHERE p.id = ?`,
      )
        .bind(target.principalId)
        .first(),
    ).toEqual({ lifecycle: "active", jobs: 0 });
  });

  it("refuses pushes, saying why where git prints it", async () => {
    const discovery = createExecutionContext();
    const advertised = await createApp().fetch(
      new Request(`${ORIGIN}/someone/repo.git/info/refs?service=git-receive-pack`),
      { ...env, ...MAINTENANCE },
      discovery,
    );
    await waitOnExecutionContext(discovery);
    expect(new TextDecoder().decode(await advertised.arrayBuffer())).toContain(
      "ERR Pushes are paused for maintenance",
    );
    const ctx = createExecutionContext();
    const response = await createApp().fetch(
      new Request(`${ORIGIN}/someone/repo.git/git-receive-pack`, {
        method: "POST",
        headers: { "Content-Type": "application/x-git-receive-pack-request" },
        body: new Uint8Array(4),
      }),
      { ...env, ...MAINTENANCE },
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("300");
  });

  it("leaves an abandoned generation as it is (settling it deletes from the read model)", async () => {
    const owner = await user();
    const id = uniqueId("rep");
    await env.DIRECTORY.prepare(
      `INSERT INTO repos (id, owner_id, name, network_id, org_shard, visibility, state, created_at,
         updated_at, generating_since)
       VALUES (?, ?, ?, ?, 'default', 'private', 'active', 0, 0, 1)`,
    )
      .bind(id, owner.principalId, id.toLowerCase(), uniqueId("net"))
      .run();
    const since = () =>
      env.DIRECTORY.prepare("SELECT generating_since AS since FROM repos WHERE id = ?")
        .bind(id)
        .first<{ since: number | null }>();
    const metrics = { count() {}, gauge() {}, timing() {} } as unknown as Parameters<
      typeof runMaintenance
    >[1];
    await runMaintenance({ ...env, ...MAINTENANCE } as Env, metrics).catch(() => {});
    expect(await since()).toEqual({ since: 1 });
    // Without maintenance it is settled (its object never confirms it).
    await runMaintenance(env, metrics).catch(() => {});
    expect(await since()).not.toEqual({ since: 1 });
  });

  it("puts a queue's messages back for later, acknowledged once sent", async () => {
    const sent: {
      body: unknown;
      delaySeconds: number | undefined;
      contentType: string | undefined;
    }[] = [];
    const queue = {
      send: async (body: unknown, options?: { delaySeconds?: number; contentType?: string }) => {
        sent.push({ body, delaySeconds: options?.delaySeconds, contentType: options?.contentType });
      },
    };
    const batch = createMessageBatch(EVENTS_QUEUE, [
      { id: "m1", timestamp: new Date(), attempts: 3, body: { sourceId: "rep_1", events: [] } },
      // A body JSON could not carry (no producer sends one): by structured clone.
      { id: "m2", timestamp: new Date(), attempts: 1, body: { sourceId: "rep_2", n: 2n } },
    ]);
    const ctx = createExecutionContext();
    await consume(batch, untouchable({ EVENTS: queue }), ctx);
    const result = await getQueueResult(batch, ctx);
    expect(result.explicitAcks.sort()).toEqual(["m1", "m2"]);
    expect(result.retryMessages).toEqual([]);
    const delaySeconds = MAINTENANCE_RESEND_DELAY_SECONDS;
    expect(sent).toEqual([
      { body: { sourceId: "rep_1", events: [] }, delaySeconds, contentType: "json" },
      { body: { sourceId: "rep_2", n: 2n }, delaySeconds, contentType: "v8" },
    ]);
  });

  it("retries a message it could not put back", async () => {
    const queue = {
      send: async () => {
        throw new Error("queue unavailable");
      },
    };
    const batch = createMessageBatch("fyrden-effects-feed", [
      { id: "m1", timestamp: new Date(), attempts: 1, body: { v: 1, sink: "feed", ids: ["e"] } },
    ]);
    const ctx = createExecutionContext();
    await consume(batch, untouchable({ EFFECTS_FEED: queue }), ctx);
    const result = await getQueueResult(batch, ctx);
    expect(result.explicitAcks).toEqual([]);
    expect(result.retryMessages).toMatchObject([{ msgId: "m1" }]);
  });

  it("keeps the effects cron and the maintenance tasks that write the read model from starting", async () => {
    const effectsCron = createScheduledController({ cron: "2-59/5 * * * *" });
    await worker.scheduled?.(effectsCron, untouchable());
    await expect(
      worker.scheduled?.(effectsCron, untouchable({ FYRDEN_READ_MODEL_MAINTENANCE: "off" })),
    ).rejects.toThrow("tasks failed");
    // The maintenance's other tasks still run; none of those that write the read model do (with
    // the switch off, they do).
    const metrics = { count() {}, gauge() {}, timing() {} } as unknown as Parameters<
      typeof runMaintenance
    >[1];
    await runMaintenance(untouchable(), metrics);
    await expect(
      runMaintenance(untouchable({ FYRDEN_READ_MODEL_MAINTENANCE: "off" }), metrics),
    ).rejects.toThrow("scheduled task");
  });
});
