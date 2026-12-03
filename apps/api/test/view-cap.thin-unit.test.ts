// The base's view compaction merges a borrowed thin pack and its completion
// pack as one unit. Its merge records are capped per output, so a later
// import can find one pack of the unit read through the output and the
// other not: it borrows the whole unit again, never the thin pack alone,
// and the compaction that follows still holds every base the thin pack's
// deltas name.
import { env } from "cloudflare:workers";
import { uniqueId } from "@fyrden/testing";
import { describe, expect, inject, it } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { liveViewPacks } from "../src/network/member.js";
import { readyToPublish } from "../src/network/pull-import.js";
import type { ViewPack } from "../src/network/types.js";
import { MAX_MERGED_PER_PACK, VIEW_COMPACT_JOB } from "../src/network/view-cap.js";
import { api, json, user, type Who } from "./helpers/api.js";
import { moveRef } from "./helpers/gc.js";
import { scopedToken } from "./helpers/principals.js";
import { postPush } from "./helpers/push.js";
import { pushBody, ZERO } from "./helpers/push-fixtures.js";
import { inRepo } from "./helpers/repo-git.js";

type Stub = DurableObjectStub<RepoDO>;

const fx = inject("pushFixtures");

async function pushTo(
  who: Who,
  repo: { id: string; name: string },
  ref: string,
  pack: string,
  to: string,
) {
  const pushed = await postPush(
    {
      repo: { id: repo.id, name: repo.name, stub: env.REPO.getByName(repo.id) },
      owner: { principalId: who.principalId, token: await scopedToken(who.principalId, [], "git") },
      path: `/${who.handle}/${repo.name}.git`,
    },
    pushBody([{ old: ZERO, new: to, ref }], { pack }),
  );
  expect(pushed.report).toContain(`ok ${ref}\n`);
}

const borrowed = (stub: Stub) =>
  inRepo(stub, (r: RepoDO) =>
    r.git.context.storage.sql
      .exec<{ pack_id: string; unit_id: string | null }>(
        `SELECT pack_id, unit_id FROM packs WHERE origin = 'borrowed' AND state = 'live'
         ORDER BY created_at, pack_id`,
      )
      .toArray(),
  );

const merged = (stub: Stub) =>
  inRepo(stub, (r: RepoDO) =>
    Object.fromEntries(
      r.git.context.storage.sql
        .exec<{ pack_id: string; into_pack_id: string }>(
          "SELECT pack_id, into_pack_id FROM view_merged",
        )
        .toArray()
        .map((m) => [m.pack_id, m.into_pack_id]),
    ),
  );

const compactionState = (stub: Stub) =>
  inRepo(stub, (r: RepoDO) => r.git.jobs.get(VIEW_COMPACT_JOB)?.state);

async function compactView(stub: Stub, max = 20): Promise<string | undefined> {
  let state: string | undefined;
  for (let i = 0; i < max && state !== "done"; i++) {
    await inRepo(stub, (r: RepoDO) => r.alarm());
    state = await compactionState(stub);
  }
  return state;
}

/**
 * A base whose view compaction merged a fork's thin pack and its completion
 * pack into one output, then that output and another pack into a later one,
 * whose cap on merge records dropped the thin pack's alone. `open` opens a
 * pull request from a branch of the fork; `again` is a branch of the fork at
 * the revision the base imported last.
 */
async function thinRecordDropped() {
  const owner = await user();
  const contributor = await user();
  const made = await json<{ id: string; name: string }>(
    api("POST", "/user/repos", owner.token, { name: uniqueId("base") }),
  );
  const base = { ...made.body, path: `/repos/${owner.handle}/${made.body.name}` };
  const stub = env.REPO.getByName(base.id);
  await pushTo(owner, base, "refs/heads/main", fx.packC2, fx.c2);
  await api("PUT", `${base.path}/collaborators/${contributor.handle}`, owner.token, {
    permission: "pull",
  });
  const forked = await json<{ id: string; name: string }>(
    api("POST", `${base.path}/forks`, contributor.token, { name: uniqueId("fork") }),
  );
  expect(forked.status).toBe(201);
  const fork = { ...forked.body, path: `/repos/${contributor.handle}/${forked.body.name}` };
  const forkStub = env.REPO.getByName(fork.id);
  // The fork's thin pack and its completion pack: one unit of its own.
  await pushTo(contributor, fork, "refs/heads/rewrite", fx.packOrphanThinOnC2, fx.orphan);
  const unit = await inRepo(forkStub, (r: RepoDO) => {
    const completion = r.git.registry.inState("live").find((p) => p.kind === "completion");
    const thin = completion && r.git.registry.unitOf(completion).find((p) => p.kind === "receive");
    return { thin: thin?.packId as string, completion: completion?.packId as string };
  });
  expect(unit.thin && unit.completion).toBeTruthy();
  const commit = async (file: string) => {
    const done = await json<{ commit: { sha: string } }>(
      api("POST", `${fork.path}/file-commits`, contributor.token, {
        branch: "rewrite",
        message: "change",
        changes: [{ path: file, content: `${file}\n` }],
      }),
    );
    expect(done.status).toBe(201);
    return done.body.commit.sha;
  };
  await commit("c.txt");
  // Room for two borrowed packs.
  await inRepo(stub, (r: RepoDO) => {
    r.packCap = { ...r.packCap, cap: 30 };
  });
  const open = (head: string) =>
    json(
      api("POST", `${base.path}/pulls`, contributor.token, {
        title: "From a fork",
        head: `${contributor.handle}:${head}`,
        base: "main",
      }),
    );
  expect((await open("rewrite")).status).toBe(201);
  // The thin pack, its completion pack and the commit's pack: the unit is merged first.
  expect(await compactView(stub)).toBe("done");
  const [first, output] = await borrowed(stub);
  expect(await merged(stub)).toEqual({
    [unit.thin]: output?.pack_id,
    [unit.completion]: output?.pack_id,
  });
  // The output had merges recorded after the unit's (rows standing for 253 later swaps), and
  // the unit's records order the thin pack's last: the next swap's cap drops it alone.
  await inRepo(stub, (r: RepoDO) => {
    const sql = r.git.context.storage.sql;
    sql.exec("UPDATE view_merged SET merged_at = 1 WHERE pack_id = ?", unit.thin);
    sql.exec("UPDATE view_merged SET merged_at = 2 WHERE pack_id = ?", unit.completion);
    for (let i = 0; i < MAX_MERGED_PER_PACK - 3; i++)
      sql.exec(
        "INSERT INTO view_merged (pack_id, into_pack_id, merged_at) VALUES (?, ?, 3)",
        uniqueId("filler"),
        output?.pack_id,
      );
  });
  // A later commit of the pull request: the commit's pack and the output are merged.
  const tip = await commit("d.txt");
  for (const id of [base.id, fork.id, base.id])
    for (let i = 0; i < 3; i++) await inRepo(env.REPO.getByName(id), (r: RepoDO) => r.alarm());
  expect(await compactView(stub)).toBe("done");
  const view = await borrowed(stub);
  expect(view).toHaveLength(2);
  const later = view[1]?.pack_id;
  expect(view.map((p) => p.pack_id)).not.toContain(first?.pack_id);
  const records = await merged(stub);
  expect(records[unit.completion]).toBe(later);
  expect(records[unit.thin]).toBeUndefined();
  await moveRef(forkStub, "refs/heads/again", null, tip);
  // The fork's packs as it exports them.
  const exported = await inRepo(forkStub, (r: RepoDO) => liveViewPacks(r.git));
  return { stub, unit, open, tip, fork, exported };
}

const unitInView = async (stub: Stub, unit: { thin: string; completion: string }) => {
  const ids = (await borrowed(stub)).map((p) => p.pack_id);
  return [unit.thin, unit.completion].filter((id) => ids.includes(id));
};

describe("a borrowed thin pack whose merge record the output's cap dropped", () => {
  it("is borrowed again with its completion pack, and the compaction brings the view within its cap", async () => {
    const { stub, unit, open } = await thinRecordDropped();
    expect((await open("again")).status).toBe(201);
    expect(await unitInView(stub, unit)).toEqual([unit.thin, unit.completion]);
    // The run merges the unit whole (its deltas' bases among its sources).
    expect(await compactView(stub)).toBe("done");
    expect(await borrowed(stub)).toHaveLength(2);
  });

  it("borrowed alone by the previous release, is completed by the next import of its unit", async () => {
    const { stub, unit, open, tip, fork, exported } = await thinRecordDropped();
    const thin = exported.find((p) => p.packId === unit.thin) as ViewPack;
    // As the previous release adopted it: the thin pack alone, the completion pack read through
    // the output.
    const saved = await inRepo(stub, (r: RepoDO) => {
      const now = r.git.context.now();
      r.git.context.storage.sql.exec(
        `INSERT INTO packs (pack_id, network_id, r2_key, origin, kind, state, object_count,
           bytes, all_reachable, unit_id, created_at, last_touched_at)
         VALUES (?, ?, ?, 'borrowed', ?, 'live', ?, ?, 0, ?, ?, ?)`,
        thin.packId,
        thin.networkId,
        thin.r2Key,
        thin.kind,
        thin.objectCount,
        thin.bytes,
        thin.unitId,
        thin.createdAt,
        now,
      );
      // The base's own pack among them, replaced meanwhile: the refusal leaves it so.
      const own = exported.find((p) => p.origin === "borrowed" && p.unitId !== thin.unitId);
      r.git.context.storage.sql.exec(
        "UPDATE packs SET state = 'superseded' WHERE pack_id = ? AND origin = 'own'",
        own?.packId,
      );
      // Its saved import, about to publish: started again, to borrow the unit whole.
      const ready = readyToPublish(
        {
          git: r.git,
          ownCap: () => r.packCap.cap,
          rewriteObjects: () => r.maintenance.maxRewriteObjects,
        },
        {
          importId: uniqueId("import"),
          headRepoId: fork.id,
          sha: tip,
          step: "publish",
          leaseId: null,
          state: { packs: exported, networkId: r.git.networkId() },
        },
      );
      return {
        ready,
        own: r.git.context.storage.sql
          .exec<{ state: string }>("SELECT state FROM packs WHERE pack_id = ?", own?.packId)
          .one().state,
      };
    });
    expect(saved).toEqual({ ready: false, own: "superseded" });
    expect(await unitInView(stub, unit)).toEqual([unit.thin]);
    expect((await open("again")).status).toBe(201);
    expect(await unitInView(stub, unit)).toEqual([unit.thin, unit.completion]);
    expect(await compactView(stub)).toBe("done");
    expect(await borrowed(stub)).toHaveLength(2);
  });
  it("stays read through the merge while the base reads the thin pack as its own", async () => {
    const { stub, unit, open, exported } = await thinRecordDropped();
    const thin = exported.find((p) => p.packId === unit.thin) as ViewPack;
    // As a pull import that took the base's own thin pack back leaves it (view compaction
    // never takes an own pack).
    await inRepo(stub, (r: RepoDO) => {
      const now = r.git.context.now();
      r.git.context.storage.sql.exec(
        `INSERT INTO packs (pack_id, network_id, r2_key, origin, kind, state, object_count,
           bytes, all_reachable, unit_id, created_at, last_touched_at)
         VALUES (?, ?, ?, 'own', ?, 'live', ?, ?, 0, ?, ?, ?)`,
        thin.packId,
        thin.networkId,
        thin.r2Key,
        thin.kind,
        thin.objectCount,
        thin.bytes,
        thin.unitId,
        thin.createdAt,
        now,
      );
    });
    const before = await borrowed(stub);
    const records = await merged(stub);
    expect((await open("again")).status).toBe(201);
    expect(await borrowed(stub)).toEqual(before);
    expect(await merged(stub)).toEqual(records);
  });
});
