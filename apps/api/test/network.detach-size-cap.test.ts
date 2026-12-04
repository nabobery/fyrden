import { beforeAll, describe, expect, inject, it } from "vitest";
import { loadFixture } from "./helpers/fetch-repo.js";
import { createRepo, type TestRepo } from "./helpers/git-http.js";
import { fork, inNetwork, type Owner, runDetach } from "./helpers/network.js";
import { principalWithToken } from "./helpers/principals.js";
import { inRepo } from "./helpers/repo-git.js";

const fx = inject("gcFixtures");

let owner: Owner;
beforeAll(async () => {
  owner = await principalWithToken("user", "git");
});

async function forked(): Promise<{ f: TestRepo; networkId: string }> {
  const p = await createRepo(owner.principalId);
  await loadFixture(p.stub, fx.repo, { allReachable: false });
  const { repo: f } = await fork(owner, p, owner);
  return { f, networkId: await inRepo(p.stub, ({ git }) => git.networkId()) };
}

const sizeOf = (repo: TestRepo) =>
  inRepo(repo.stub, ({ git }) => {
    const sql = git.context.storage.sql;
    const packs = sql
      .exec<{ bytes: number; objects: number }>(
        `SELECT sum(bytes) AS bytes, sum(object_count) AS objects FROM packs
         WHERE state = 'live'`,
      )
      .one();
    const commits = sql.exec<{ n: number }>("SELECT count(*) AS n FROM commits").one().n;
    return { packBytes: packs.bytes, objects: packs.objects, commits };
  });

const stateOf = (repo: TestRepo, networkId: string) =>
  Promise.all([
    inRepo(repo.stub, ({ git }) => ({
      networkId: git.networkId(),
      job: git.jobs.get("detach")?.state ?? null,
      networks: git.context.storage.sql
        .exec<{ network_id: string }>("SELECT network_id FROM networks ORDER BY network_id")
        .toArray()
        .map((r) => r.network_id),
    })),
    inNetwork(networkId, (n) => n.status().members.find((m) => m.repoId === repo.id)?.state),
  ]).then(([repoState, member]) => ({ ...repoState, member }));

const detach = (networkId: string, repoId: string) =>
  inNetwork(networkId, (n) => n.detach({ networkId, repoId }));

describe("detach size limits", () => {
  for (const [limit, message] of [
    ["packBytes", /pack bytes/],
    ["objects", /objects/],
    ["commits", /commits/],
  ] as const)
    it(`one over the ${limit} limit is refused; the repository is unchanged and its member active again`, async () => {
      const { f, networkId } = await forked();
      const size = await sizeOf(f);
      await inRepo(f.stub, (r) => {
        r.detachLimits = { ...size, [limit]: size[limit] - 1 };
      });
      const before = await stateOf(f, networkId);
      const refused = await detach(networkId, f.id);
      expect(refused).toMatchObject({ ok: false, code: "too_large" });
      if (!refused.ok) expect(refused.error).toMatch(message);
      expect(await stateOf(f, networkId)).toEqual(before);
      expect(before).toMatchObject({ networkId, job: null, member: "active" });
    });

  it("at every limit exactly, the detach starts and finishes", async () => {
    const { f, networkId } = await forked();
    const size = await sizeOf(f);
    await inRepo(f.stub, (r) => {
      r.detachLimits = size;
    });
    const detached = await detach(networkId, f.id);
    expect(detached.ok).toBe(true);
    expect(await runDetach(f.stub)).toBe("done");
  });

  for (const fields of ["object_count = NULL", "object_count = NULL, bytes = NULL"])
    it(`a live pack without an object count is refused (${fields})`, async () => {
      const { f, networkId } = await forked();
      await inRepo(f.stub, ({ git }) => {
        git.context.storage.sql.exec(
          `UPDATE packs SET ${fields} WHERE pack_id = (SELECT pack_id FROM packs WHERE state = 'live' LIMIT 1)`,
        );
      });
      const before = await stateOf(f, networkId);
      const refused = await detach(networkId, f.id);
      expect(refused).toMatchObject({ ok: false, code: "too_large" });
      if (!refused.ok) expect(refused.error).toMatch(/object count/);
      expect(await stateOf(f, networkId)).toEqual(before);
    });

  it("objects over the rewrite budget are refused before anything changes", async () => {
    const { f, networkId } = await forked();
    const size = await sizeOf(f);
    await inRepo(f.stub, (r) => {
      r.maintenance = { ...r.maintenance, maxRewriteObjects: size.objects - 1 };
    });
    const before = await stateOf(f, networkId);
    const refused = await detach(networkId, f.id);
    expect(refused).toMatchObject({ ok: false, code: "too_large" });
    if (!refused.ok) expect(refused.error).toMatch(/objects/);
    expect(await stateOf(f, networkId)).toEqual(before);
    expect(before).toMatchObject({ networkId, job: null, member: "active" });
  });

  for (const budget of ["one object", "the closure but not the packs it reads"] as const)
    it(`a round over a rewrite budget lowered after the start (${budget}) fails its attempt and writes no pack`, async () => {
      const { f, networkId } = await forked();
      const size = await sizeOf(f);
      const detached = await detach(networkId, f.id);
      if (!detached.ok) throw new Error(detached.error);
      // The fixture has objects no ref reaches, so the closure is smaller than the packs.
      const limit = budget === "one object" ? 1 : size.objects - 1;
      await inRepo(f.stub, (r) => {
        r.maintenance = { ...r.maintenance, maxRewriteObjects: limit };
      });
      const failed = await inRepo(f.stub, async (r) => {
        for (let i = 0; i < 20 && (r.git.jobs.get("detach")?.attempts ?? 0) === 0; i++)
          await r.alarm();
        const sql = r.git.context.storage.sql;
        return {
          state: r.git.jobs.get("detach")?.state,
          error: sql
            .exec<{ e: string | null }>("SELECT last_error AS e FROM jobs WHERE job_id = 'detach'")
            .one().e,
          written: sql
            .exec<{ n: number }>(
              "SELECT count(*) AS n FROM packs WHERE network_id = ?",
              detached.newNetworkId,
            )
            .one().n,
        };
      });
      expect(failed.state).not.toBe("done");
      expect(failed.error).toMatch(/rewrite/);
      expect(failed.written).toBe(0);
    });
});
