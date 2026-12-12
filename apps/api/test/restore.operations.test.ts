// The restore operations through REST, as an instance administrator: the
// restore generation's compare-and-set with its audit row, and a fork
// network's restore holds placed, read and lifted for a repository.

import { env, exports } from "cloudflare:workers";
import { RESTORE_NETWORKS_MAX } from "@fyrden/api-contract";
import { createIdFactory, secureRandomBytes } from "@fyrden/domain";
import { uniqueId } from "@fyrden/testing";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { allocateEpoch } from "../src/events/epochs.js";
import { NETWORK_GC_JOB_ID } from "../src/network/runtime.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { loadFixture } from "./helpers/fetch-repo.js";
import { createRepo, ORIGIN } from "./helpers/git-http.js";
import { fork, inNetwork, type Owner } from "./helpers/network.js";
import { principalWithToken } from "./helpers/principals.js";
import { inRepo, newNetworkId } from "./helpers/repo-git.js";

const fx = inject("gcFixtures");

let admin: Who;
let owner: Owner;
beforeAll(async () => {
  admin = await user(true);
  owner = await principalWithToken("user", "git");
});

const epochOf = async (repoId: string) =>
  (
    await env.DIRECTORY.prepare("SELECT epoch_gen FROM source_epochs WHERE source_id = ?")
      .bind(repoId)
      .first<{ epoch_gen: number }>()
  )?.epoch_gen;

const audits = async (repoId: string) =>
  (
    await env.DIRECTORY.prepare(
      "SELECT action, actor_id, details FROM audit_log WHERE target_id = ? ORDER BY seq",
    )
      .bind(repoId)
      .all<{ action: string; actor_id: string; details: string }>()
  ).results.filter((r) => r.action === "repo.restore_generation.advance");

type NetworkStatus = {
  network_id: string;
  recorded: boolean;
  member: string | null;
  paused: boolean;
  hold_count: number;
  holds?: { repo_id: string }[];
  jobs: { gc: { state: string } | null };
  deletions: { count: number; fenced_count: number; fenced?: string[]; pending?: string[] };
};

const keyed = (method: string, path: string, key: string) =>
  exports.default.fetch(`${ORIGIN}/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${admin.token}`, "Idempotency-Key": key },
  });

const outcome = (answer: Outcomes, networkId: string) =>
  answer.networks.find((n) => n.network_id === networkId);

type Outcomes = {
  repo_id: string;
  complete: boolean;
  discovered: boolean;
  networks: (
    | { network_id: string; ok: true; status: NetworkStatus }
    | { network_id: string; ok: false; error: { code: string }; retryable: boolean }
  )[];
};

describe("admin.restore.generation.advance", () => {
  it("advances from the expected generation once, with its audit row", async () => {
    const repo = await createRepo(admin.principalId);
    await allocateEpoch(env.DIRECTORY, repo.id);
    const path = `/admin/repos/${repo.id}/restore/generation`;
    expect(await json(api("POST", path, admin.token, { expected: 1 }))).toEqual({
      status: 200,
      body: { repo_id: repo.id, epoch_gen: 2 },
    });
    expect(await epochOf(repo.id)).toBe(2);
    const stale = await json<{ code: string; detail: string }>(
      api("POST", path, admin.token, { expected: 1 }),
    );
    expect(stale).toMatchObject({ status: 409, body: { code: "generation_changed" } });
    expect(stale.body.detail).toContain("2");
    expect(await epochOf(repo.id)).toBe(2);
    const rows = await audits(repo.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actor_id).toBe(admin.principalId);
    expect(JSON.parse(rows[0]?.details ?? "{}")).toEqual({ from: 1, to: 2 });
  });

  it("refuses an unknown repository, and one without a generation, creating none", async () => {
    const unknown = uniqueId("rep");
    expect(
      await json(
        api("POST", `/admin/repos/${unknown}/restore/generation`, admin.token, { expected: 1 }),
      ),
    ).toMatchObject({ status: 404, body: { code: "repo_not_found" } });
    const repo = await createRepo(admin.principalId);
    expect(
      await json(
        api("POST", `/admin/repos/${repo.id}/restore/generation`, admin.token, { expected: 1 }),
      ),
    ).toMatchObject({ status: 404, body: { code: "repo_not_found" } });
    expect(await epochOf(repo.id)).toBeUndefined();
    expect(await audits(repo.id)).toEqual([]);
  });
});

describe("admin.restore.network_gc", () => {
  it("holds the networks saved with an undo bookmark even when the restored object lost them", async () => {
    const repo = await createRepo(owner.principalId);
    const current = await inRepo(repo.stub, ({ git }) => git.networkId());
    const saved = newNetworkId();
    const path = `/admin/repos/${repo.id}/restore/network-gc`;
    const pause = (network_ids: string[]) =>
      json<Outcomes>(api("POST", `${path}/pause`, admin.token, { network_ids }));
    expect(await pause([saved, "invalid"])).toMatchObject({ status: 404 });
    expect(await inNetwork(current, (n) => n.registry.paused())).toBe(false);
    const result = await pause([saved, current]);
    expect(result).toMatchObject({ status: 200, body: { complete: true } });
    expect(result.body.networks.map((n) => n.network_id)).toEqual([current, saved].sort());
    expect(await inNetwork(saved, (n) => n.registry.paused())).toBe(true);
  });

  it("accepts the full list of paused networks when resuming", async () => {
    const repo = await createRepo(owner.principalId);
    const current = await inRepo(repo.stub, ({ git }) => git.networkId());
    const saved = Array.from({ length: RESTORE_NETWORKS_MAX - 1 }, newNetworkId);
    const path = `/admin/repos/${repo.id}/restore/network-gc`;
    const paused = await json<Outcomes>(
      api("POST", `${path}/pause`, admin.token, { network_ids: saved }),
    );
    expect(paused.status).toBe(200);
    expect(paused.body.complete).toBe(true);
    const networkIds = paused.body.networks.map((n) => n.network_id);
    expect(networkIds).toEqual([...saved, current].sort());
    const resumed = await json<Outcomes>(
      api("POST", `${path}/resume`, admin.token, { network_ids: networkIds }),
    );
    expect(resumed.status).toBe(200);
    expect(resumed.body.complete).toBe(true);
    expect(resumed.body.networks.map((n) => n.network_id)).toEqual(networkIds);
    expect(resumed.body.networks.every((n) => n.ok && !n.status.paused)).toBe(true);
  });

  it("holds every network a repository was in, reports each, and lifts the holds", async () => {
    const p = await createRepo(owner.principalId);
    await loadFixture(p.stub, fx.repo);
    const { repo: f } = await fork(owner, p, owner);
    const networkId = await inRepo(p.stub, ({ git }) => git.networkId());

    const paused = await json<Outcomes>(
      api("POST", `/admin/repos/${f.id}/restore/network-gc/pause`, admin.token),
    );
    expect(paused.status).toBe(200);
    expect(paused.body).toMatchObject({ repo_id: f.id, complete: true, discovered: true });
    expect(paused.body.networks).toMatchObject([
      {
        network_id: networkId,
        ok: true,
        status: {
          recorded: true,
          member: "active",
          paused: true,
          hold_count: 1,
          deletions: { count: 0, fenced_count: 0 },
        },
      },
    ]);
    // A summary only: pack and hold lists come from the network's status.
    const summary = outcome(paused.body, networkId);
    expect(summary?.ok && summary.status).not.toHaveProperty("holds");
    expect(summary?.ok && summary.status.deletions).toEqual({ count: 0, fenced_count: 0 });
    expect(await inNetwork(networkId, (n) => n.registry.paused())).toBe(true);

    const status = await json<NetworkStatus>(
      api("GET", `/admin/repos/${f.id}/restore/networks/${networkId}`, admin.token),
    );
    expect(status).toMatchObject({
      status: 200,
      body: {
        network_id: networkId,
        paused: true,
        holds: [{ repo_id: f.id }],
        deletions: { count: 0, fenced_count: 0, fenced: [], pending: [], truncated: false },
      },
    });
    expect(
      await json(api("GET", `/admin/repos/${f.id}/restore/networks/not-a-network`, admin.token)),
    ).toMatchObject({ status: 404, body: { code: "network_not_found" } });

    const resumed = await json<Outcomes>(
      api("POST", `/admin/repos/${f.id}/restore/network-gc/resume`, admin.token, {
        network_ids: [networkId],
      }),
    );
    expect(resumed.status).toBe(200);
    expect(resumed.body).toMatchObject({ complete: true });
    expect(resumed.body.networks).toMatchObject([
      {
        network_id: networkId,
        ok: true,
        status: { paused: false, hold_count: 0, jobs: { gc: { state: "queued" } } },
      },
    ]);
    expect(await inNetwork(networkId, (n) => n.jobs.get(NETWORK_GC_JOB_ID)?.state)).toBe("queued");
  });

  it("reports each network's outcome when one fails, replays it under its key, and lifts by the ids named when the repository cannot say", async () => {
    const p = await createRepo(owner.principalId);
    await loadFixture(p.stub, fx.repo);
    const { repo: f } = await fork(owner, p, owner);
    const networkId = await inRepo(p.stub, ({ git }) => git.networkId());
    // A second network F names whose object fails every hold call.
    const broken = createIdFactory(Date.now, secureRandomBytes)("net");
    await inRepo(f.stub, ({ git }) => {
      git.context.storage.sql.exec(
        "INSERT INTO networks (network_id, recorded_at) VALUES (?, 0)",
        broken,
      );
    });
    await inNetwork(broken, (n) => {
      n.context.storage.sql.exec("DROP TABLE gc_pauses");
    });
    const pausePath = `/admin/repos/${f.id}/restore/network-gc/pause`;

    const key = crypto.randomUUID();
    const paused = await json<Outcomes>(keyed("POST", pausePath, key));
    expect(paused.status).toBe(200);
    expect(paused.body).toMatchObject({ complete: false, discovered: true });
    expect(paused.body.networks).toHaveLength(2);
    expect(outcome(paused.body, networkId)).toMatchObject({
      ok: true,
      status: { paused: true, hold_count: 1 },
    });
    expect(outcome(paused.body, broken)).toMatchObject({
      ok: false,
      error: { code: "network_unavailable" },
      retryable: true,
    });
    expect(await inNetwork(networkId, (n) => n.registry.paused())).toBe(true);

    // The network's object answers again: the same key replays the saved answer without asking it.
    await inNetwork(broken, (n) => {
      n.context.storage.sql.exec(
        "CREATE TABLE gc_pauses (repo_id TEXT PRIMARY KEY, paused_at INTEGER NOT NULL) STRICT, WITHOUT ROWID",
      );
    });
    expect(await json<Outcomes>(keyed("POST", pausePath, key))).toEqual(paused);
    expect(await inNetwork(broken, (n) => n.registry.paused())).toBe(false);
    const retried = await json<Outcomes>(keyed("POST", pausePath, crypto.randomUUID()));
    expect(retried.body).toMatchObject({ complete: true, discovered: true });
    expect(outcome(retried.body, broken)).toMatchObject({ ok: true, status: { paused: true } });
    expect(await inNetwork(broken, (n) => n.registry.paused())).toBe(true);

    // The restored object cannot say which networks it was in: the named ones are lifted all the same.
    await inRepo(f.stub, ({ git }) => {
      git.context.storage.sql.exec("DROP TABLE networks");
    });
    const resumed = await json<Outcomes>(
      api("POST", `/admin/repos/${f.id}/restore/network-gc/resume`, admin.token, {
        network_ids: [networkId, broken],
      }),
    );
    expect(resumed.status).toBe(200);
    expect(resumed.body).toMatchObject({ complete: false, discovered: false });
    expect(resumed.body.networks).toHaveLength(2);
    for (const id of [networkId, broken])
      expect(outcome(resumed.body, id)).toMatchObject({
        ok: true,
        status: { paused: false, hold_count: 0 },
      });
    expect(await inNetwork(networkId, (n) => n.registry.paused())).toBe(false);
    expect(await inNetwork(broken, (n) => n.registry.paused())).toBe(false);
  });

  it("refuses a repository in more networks than one call asks, asking none", async () => {
    const p = await createRepo(owner.principalId);
    await loadFixture(p.stub, fx.repo);
    const { repo: f } = await fork(owner, p, owner);
    const networkId = await inRepo(p.stub, ({ git }) => git.networkId());
    const ids = createIdFactory(Date.now, secureRandomBytes);
    await inRepo(f.stub, ({ git }) => {
      for (let i = 0; i < RESTORE_NETWORKS_MAX; i++)
        git.context.storage.sql.exec(
          "INSERT INTO networks (network_id, recorded_at) VALUES (?, 0)",
          ids("net"),
        );
    });
    expect(
      await json(api("POST", `/admin/repos/${f.id}/restore/network-gc/pause`, admin.token)),
    ).toMatchObject({ status: 409, body: { code: "too_many_networks" } });
    expect(await inNetwork(networkId, (n) => n.registry.paused())).toBe(false);
  });

  it("answers a page of the reconciliation", async () => {
    const p = await createRepo(owner.principalId);
    const packs = await loadFixture(p.stub, fx.repo);
    const page = await json<{
      packs: { pack_id: string; ok: boolean }[];
      verified: boolean;
      unverified: string[];
    }>(
      api(
        "GET",
        `/admin/repos/${p.id}/restore/reconciliation?expected_epoch=1&limit=50`,
        admin.token,
      ),
    );
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({ repo_id: p.id, reclaim: null, verified: false, next: null });
    expect(page.body.unverified).toContain("reclaim_unfinished");
    expect(page.body.packs.map((x) => x.pack_id)).toEqual([...packs].sort());
    expect(
      await json(
        api(
          "GET",
          `/admin/repos/${uniqueId("rep")}/restore/reconciliation?expected_epoch=1`,
          admin.token,
        ),
      ),
    ).toMatchObject({ status: 404, body: { code: "repo_not_found" } });
    expect(
      await json(api("GET", `/admin/repos/${p.id}/restore/reconciliation`, admin.token)),
    ).toMatchObject({ status: 422, body: { code: "invalid_input" } });
  });
});
