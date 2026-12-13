import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  ATTRIBUTED_METRICS,
  COST_PAYER_DIMENSIONS,
  createMetrics,
  type MetricName,
} from "@fyrden/adapters-cloudflare/obs";
import { createFakeDataset, type RecordedPoint } from "@fyrden/adapters-cloudflare/obs/testing";
import { uniqueId } from "@fyrden/testing";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { countedEnv } from "../src/counted-env.js";
import type { OrgDO } from "../src/do/OrgDO.js";
import { SESSION_COOKIE } from "../src/oauth/session.js";
import { newId } from "../src/services.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { ORIGIN } from "./helpers/git-http.js";
import { testSession } from "./helpers/oauth.js";
import { driveIn } from "./helpers/org-exports.js";
import { principalWithToken } from "./helpers/principals.js";
import { inRepo, newNetworkId } from "./helpers/repo-git.js";
import { newOrg } from "./helpers/runners.js";

let member: Who;
let org: { id: string; login: string };
let full: string;
let stub: DurableObjectStub;

beforeAll(async () => {
  member = await user();
  const admin = await user(true);
  const made = await json<{ id: string; login: string }>(
    api("POST", "/admin/organizations", admin.token, {
      login: uniqueId("org").slice(0, 39),
      admin: member.handle,
    }),
  );
  expect(made.status).toBe(201);
  org = made.body;
  const repo = await json<{ id: string; name: string }>(
    api("POST", `/orgs/${org.login}/repos`, member.token, { name: uniqueId("r") }),
  );
  expect(repo.status).toBe(201);
  full = `${org.login}/${repo.body.name}`;
  stub = env.REPO.getByName(repo.body.id);
});

const billed = (points: RecordedPoint[]) =>
  points.filter((p) => ATTRIBUTED_METRICS.has(p.name as MetricName));
const payers = (points: RecordedPoint[]) => [
  ...new Set(billed(points).map((p) => p.blobs.slice(-COST_PAYER_DIMENSIONS.length).join("|"))),
];

async function pointsOf(
  path: string,
  token?: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
) {
  const headers = init.headers ?? {};
  const worker = createFakeDataset();
  const repoObject = createFakeDataset();
  await inRepo(stub as DurableObjectStub<never>, (repo) => {
    repo.metricsDataset = repoObject.dataset;
  });
  try {
    const ctx = createExecutionContext();
    const response = await createApp().fetch(
      new Request(`${ORIGIN}${path.startsWith("/auth/") ? "" : "/api"}${path}`, {
        ...init,
        headers: token === undefined ? headers : { ...headers, Authorization: `Bearer ${token}` },
      }),
      countedEnv({ ...env, METRICS: worker.dataset } as Env),
      ctx,
    );
    await response.arrayBuffer();
    await waitOnExecutionContext(ctx);
    return { status: response.status, worker: worker.points, repoObject: repoObject.points };
  } finally {
    await inRepo(stub as DurableObjectStub<never>, (repo) => {
      repo.metricsDataset = env.METRICS;
    });
  }
}

describe("who pays for a request's billed points", () => {
  it("charges the export job and its alarm to the organization", async () => {
    const owner = await user();
    const account = await newOrg(owner);
    const organization = env.ORG.getByName(account.id) as DurableObjectStub<OrgDO>;
    const { dataset, points } = createFakeDataset();
    await runInDurableObject(organization, async (instance) => {
      const metrics = instance.context.metrics;
      const spy = vi
        .spyOn(metrics, "count")
        .mockImplementation(createMetrics(dataset, metrics).count);
      try {
        const start = await instance.startExport({
          deploymentId: "test-deployment",
          requestedBy: owner.principalId,
        });
        if (!start.ok) throw new Error(start.code);
        vi.useFakeTimers({ toFake: ["Date"] });
        await driveIn(instance, start.exportId);
        expect(instance.exportStatus(start.exportId)?.state).toBe("published");
      } finally {
        vi.useRealTimers();
        spy.mockRestore();
      }
    });
    expect(
      points.filter((point) => point.name === "do.rows_written").map((p) => p.blobs[1]),
    ).toContain("jobs.claim");
    expect(points.some((point) => point.name === "r2.class_a")).toBe(true);
    expect(points.find((point) => point.name === "invocation")?.blobs).toEqual([
      "do",
      "alarm",
      "OrgDO",
      "account",
      account.id,
      "",
    ]);
    expect(payers(points)).toEqual([`account|${account.id}|`]);
  });

  it("charges a member's read of an organization's repository to the organization, in the Worker and the repository object", async () => {
    const read = await pointsOf(`/repos/${full}/branches`, member.token);
    expect(read.status).toBe(200);
    expect(billed(read.worker).map((p) => p.name)).toContain("http.request");
    expect(billed(read.repoObject).length).toBeGreaterThan(0);
    expect(payers(read.worker)).toEqual([`account|${org.id}|`]);
    expect(payers(read.repoObject)).toEqual([`account|${org.id}|`]);
  });

  it("charges a caller refused a repository to its own account, never the repository's owner", async () => {
    const stranger = await user();
    const read = await pointsOf(`/repos/${full}/branches`, stranger.token);
    expect(read.status).toBe(404);
    expect(payers(read.worker)).toEqual([`account|${stranger.principalId}|`]);
  });

  it("charges a request acting on no repository to the caller's account", async () => {
    const read = await pointsOf("/user/quota", member.token);
    expect(read.status).toBe(200);
    expect(payers(read.worker)).toEqual([`account|${member.principalId}|`]);
  });

  it("charges an agent's own token to its owner, naming the agent", async () => {
    const agent = await principalWithToken("agent", "pat", { owner: member.principalId });
    const read = await pointsOf(`/orgs/${org.login}/quota`, agent.token);
    expect(payers(read.worker)).toEqual([`account|${member.principalId}|${agent.principalId}`]);
  });

  it("keeps a delegation grant with the caller when checking repository access", async () => {
    const handle = uniqueId("bot").slice(0, 39);
    expect((await api("POST", "/agents", member.token, { handle })).status).toBe(201);
    const grant = await pointsOf("/grants", member.token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent: handle, scopes: ["contents:read"], repositories: [full] }),
    });
    expect(grant.status).toBe(201);
    expect(payers(grant.worker)).toEqual([`account|${member.principalId}|`]);
  });

  it("charges a listing across repositories to the caller, never a listed repository's owner", async () => {
    expect((await api("PUT", `/user/starred/${full}`, member.token)).status).toBe(200);
    const listed = await pointsOf("/user/starred", member.token);
    expect(listed.status).toBe(200);
    expect(payers(listed.worker)).toEqual([`account|${member.principalId}|`]);
  });

  it("charges a session-verified page to the signed-in user", async () => {
    const { cookie } = await testSession(member.principalId);
    const read = await pointsOf("/auth/passkeys", undefined, {
      headers: { Cookie: `${SESSION_COOKIE}=${cookie}` },
    });
    expect(read.status).toBe(200);
    expect(payers(read.worker)).toEqual([`account|${member.principalId}|`]);
  });

  it("charges a sign-in with a token to the user it signs in", async () => {
    const who = await user();
    const signIn = await pointsOf("/auth/token", undefined, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ token: who.token }),
    });
    expect(signIn.status).toBe(200);
    expect(payers(signIn.worker)).toEqual([`account|${who.principalId}|`]);
  });

  it("charges a new repository object's creation to its owner", async () => {
    const owner = await user();
    const created = env.REPO.getByName(newId("rep"));
    const repoObject = createFakeDataset();
    await inRepo(created, (repo) => {
      repo.metricsDataset = repoObject.dataset;
    });
    expect(
      await created.initGitStorage(newNetworkId(), "refs/heads/main", {
        ownerId: owner.principalId,
        name: uniqueId("r"),
        visibility: "private",
        epochGen: 1,
        actor: owner.principalId,
      }),
    ).toEqual({ ok: true });
    await inRepo(created, (repo) => {
      repo.metricsDataset = env.METRICS;
    });
    expect(billed(repoObject.points).length).toBeGreaterThan(0);
    expect(payers(repoObject.points)).toEqual([`account|${owner.principalId}|`]);
  });

  it("charges a request without credentials to the deployment", async () => {
    const read = await pointsOf(`/repos/${full}/branches`);
    expect(read.status).not.toBe(200);
    expect(payers(read.worker)).toEqual(["deployment||"]);
  });
});
