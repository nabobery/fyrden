// A thin pack's deltas name bases that only its completion pack (or an
// older pack) holds. Collection keeps the two together: when the bases
// become unreachable while the thin pack's objects stay reachable, every
// reachable object still reads after the collection.
import { env } from "cloudflare:workers";
import { createClockBlockCache } from "@fyrden/adapters-cloudflare";
import { createSha1Hasher, hashObject, oidFromHex, oidToHex } from "@fyrden/git-core";
import { describe, expect, inject, it } from "vitest";
import type { RepoDO } from "../src/do/RepoDO.js";
import { openLiveReader } from "../src/git/live-reader.js";
import { DAY, moveRef, objectsIn, objectsOf } from "./helpers/gc.js";
import { createRepo } from "./helpers/git-http.js";
import { advance, now, packStates, runJob, setPolicy } from "./helpers/maintenance.js";
import { fork } from "./helpers/network.js";
import { principalWithToken } from "./helpers/principals.js";
import { pushBody, reportLines, ZERO } from "./helpers/push-fixtures.js";
import { inRepo, newRepo } from "./helpers/repo-git.js";

type Stub = DurableObjectStub<RepoDO>;

const fx = inject("pushFixtures");
const MAIN = "refs/heads/main";
const sha1 = () => createSha1Hasher({ detectCollisions: false });
const REWRITE = "refs/heads/rewrite";

async function push(stub: Stub, bytes: Uint8Array) {
  const begun = await stub.beginPush({ principal: "usr_thin", tokenId: "tok_thin" });
  if (!begun.ok) throw new Error(begun.error);
  await env.GIT.put(begun.bodyKey, bytes);
  let progress = await stub.runPush(begun.uploadId, bytes.length, 10_000);
  for (let i = 0; progress.state === "indexing" && i < 100; i++)
    progress = await stub.pushStatus(begun.uploadId, 10_000);
  const response =
    progress.state === "done"
      ? progress.response
      : await stub.finalizePush(begun.uploadId, {
          tokenId: "tok_thin",
          decidedAt: await now(stub),
        });
  return reportLines(response).report;
}

const ok = (ref: string) => ["unpack ok\n", `ok ${ref}\n`, "0000"];

/** Reads each object through the live view: its type, or the error's message. */
const readAll = (stub: Stub, oids: readonly string[]) =>
  inRepo(stub, async (repo) => {
    const reader = await openLiveReader(
      { git: repo.git, memoryBlocks: createClockBlockCache() },
      { deltaBaseCacheBytes: 1 << 20, maxCacheCalls: 0 },
    );
    if (!reader) throw new Error("no live packs");
    try {
      const out: Record<string, string> = {};
      for (const oid of oids) {
        out[oid] = await reader.readObject(oidFromHex(oid)).then(
          (found) => found?.type ?? "missing",
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        );
      }
      return out;
    } finally {
      reader.release();
    }
  });

/** A repository with c2 on main and `pack` (thin on c2, not its descendant) pushed to `rewrite` at `tip`. */
async function rewritten(pack: string, tip: string, stub?: Stub) {
  stub ??= (await newRepo()).stub;
  await setPolicy(stub);
  expect(
    await push(stub, pushBody([{ old: ZERO, new: fx.c2, ref: MAIN }], { pack: fx.packC2 })),
  ).toEqual(ok(MAIN));
  expect(await push(stub, pushBody([{ old: ZERO, new: tip, ref: REWRITE }], { pack }))).toEqual(
    ok(REWRITE),
  );
  expect((await packStates(stub)).filter((p) => p.state === "live").map((p) => p.kind)).toContain(
    "completion",
  );
  return stub;
}

/** Drops main, then collects past the reflog's retention (90 days). */
async function collectWithoutMain(stub: Stub) {
  await moveRef(stub, MAIN, fx.c2, null);
  await advance(stub, 91 * DAY);
  expect(["done", "scheduled"]).toContain((await runJob(stub, "gc")).state);
}

const orphanObjects = () => ({
  [fx.orphan]: "commit",
  [fx.orphanTree]: "tree",
  [fx.orphanBlob]: "blob",
});

async function expectOrphanReadable(stub: Stub) {
  expect(await readAll(stub, Object.keys(orphanObjects()))).toEqual(orphanObjects());
}

describe("collection of a thin pack's unit", () => {
  it("keeps reachable deltas readable when only the completion pack held their base", async () => {
    const stub = await rewritten(fx.packOrphanThinOnC2, fx.orphan);
    await collectWithoutMain(stub);
    await expectOrphanReadable(stub);
    expect(await objectsIn(stub, "garbage")).toContain(fx.c2);
    const kinds = (await packStates(stub)).filter((p) => p.state === "live").map((p) => p.kind);
    expect(kinds).toEqual(["gc"]);
  });

  it("counts the whole unit against the rewrite budget", async () => {
    const stub = await rewritten(fx.packOrphanThinOnC2, fx.orphan);
    // Objects of every live pack but the thin one (the receive pack in the completion's unit).
    const outsideThin = await inRepo(stub, async ({ git }) => {
      const live = git.registry.inState("live");
      const thin = live.find(
        (p) =>
          p.kind === "receive" &&
          live.some((q) => q.kind === "completion" && q.unitId === p.unitId),
      );
      let objects = 0;
      for (const p of live) if (p !== thin) objects += (await objectsOf(git, p.packId)).length;
      return objects;
    });
    // Room for main's pack and the completion pack, not for the thin pack as well.
    await setPolicy(stub, { maxRewriteObjects: outsideThin });
    const before = await packStates(stub);
    await collectWithoutMain(stub);
    expect((await packStates(stub)).map((p) => [p.pack_id, p.state])).toEqual(
      before.map((p) => [p.pack_id, p.state]),
    );
    await expectOrphanReadable(stub);
  });

  it("leaves a unit alone while everything in it is reachable", async () => {
    const { stub } = await newRepo();
    await setPolicy(stub);
    expect(
      await push(stub, pushBody([{ old: ZERO, new: fx.c2, ref: MAIN }], { pack: fx.packC2 })),
    ).toEqual(ok(MAIN));
    expect(
      await push(
        stub,
        pushBody([{ old: fx.c2, new: fx.c3, ref: MAIN }], { pack: fx.packC3ThinOnC2 }),
      ),
    ).toEqual(ok(MAIN));
    const before = await packStates(stub);
    await advance(stub, 91 * DAY);
    expect(["done", "scheduled"]).toContain((await runJob(stub, "gc")).state);
    const after = await packStates(stub);
    expect(after.map((p) => [p.pack_id, p.kind, p.state])).toEqual(
      before.map((p) => [p.pack_id, p.kind, p.state]),
    );
    expect(after.map((p) => p.kind).sort()).toEqual(["completion", "receive", "receive"]);
  });

  it("keeps reachable deltas readable when the thin pack is split too", async () => {
    const stub = await rewritten(fx.packOrphanChildThinOnC2, fx.orphanChild);
    await moveRef(stub, REWRITE, fx.orphanChild, fx.orphan);
    await collectWithoutMain(stub);
    await expectOrphanReadable(stub);
    const garbage = await objectsIn(stub, "garbage");
    expect(garbage).toContain(fx.orphanChild);
    expect(garbage).toContain(fx.c2);
    expect(await objectsIn(stub, "live")).not.toContain(fx.orphanChild);
  });

  it("keeps a fork's borrowed unit in its view while the unit's deltas are reachable", async () => {
    const owner = await principalWithToken("user", "git");
    const parent = await createRepo(owner.principalId);
    await rewritten(fx.packOrphanThinOnC2, fx.orphan, parent.stub);
    const { repo } = await fork(owner, parent, owner);
    await setPolicy(repo.stub);
    await collectWithoutMain(repo.stub);
    await expectOrphanReadable(repo.stub);
    const states = (await packStates(repo.stub)).map((p) => [p.kind, p.state]);
    expect(states.sort()).toEqual([
      ["completion", "live"],
      ["receive", "garbage"],
      ["receive", "live"],
    ]);
  });

  it("brings a fork's borrowed unit back whole when its deltas are reached again", async () => {
    const owner = await principalWithToken("user", "git");
    const parent = await createRepo(owner.principalId);
    await rewritten(fx.packOrphanThinOnC2, fx.orphan, parent.stub);
    const { repo } = await fork(owner, parent, owner);
    await setPolicy(repo.stub);
    // Only b.txt (in main's pack, reaching nothing else) stays reachable: the unit leaves the view.
    const two = oidToHex(await hashObject(sha1, "blob", new TextEncoder().encode("two\n")));
    await moveRef(repo.stub, "refs/tags/two", null, two);
    await moveRef(repo.stub, REWRITE, fx.orphan, null);
    await collectWithoutMain(repo.stub);
    const kinds = async (state: string) =>
      (await packStates(repo.stub))
        .filter((p) => p.state === state)
        .map((p) => p.kind)
        .sort();
    expect(await kinds("garbage")).toEqual(["completion", "receive"]);
    await moveRef(repo.stub, REWRITE, null, fx.orphan);
    expect(["done", "scheduled"]).toContain((await runJob(repo.stub, "gc")).state);
    expect(await kinds("live")).toEqual(["completion", "receive", "receive"]);
    await expectOrphanReadable(repo.stub);
  });

  // A pull import revives a retained unit pack with its own origin and adopts a missing one as
  // borrowed: one unit, two origins.
  it.each(["receive", "completion"])(
    "keeps a unit with packs of both origins readable (own %s pack)",
    async (ownKind) => {
      const owner = await principalWithToken("user", "git");
      const parent = await createRepo(owner.principalId);
      await rewritten(fx.packOrphanThinOnC2, fx.orphan, parent.stub);
      const { repo } = await fork(owner, parent, owner);
      await setPolicy(repo.stub);
      await inRepo(repo.stub, ({ git }) => {
        git.context.storage.sql
          .exec("UPDATE packs SET origin = 'own' WHERE kind = ? AND unit_id IS NOT NULL", ownKind)
          .toArray();
      });
      await collectWithoutMain(repo.stub);
      await expectOrphanReadable(repo.stub);
    },
  );
});
