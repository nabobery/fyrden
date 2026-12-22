import { oidFromHex } from "@fyrden/git-core";
import type { RepoDO } from "../../src/do/RepoDO.js";
import type { DetachCursor } from "../../src/network/detach.js";
import { objectsOf } from "./gc.js";
import type { TestRepo } from "./git-http.js";
import { setOffset } from "./maintenance.js";
import { inNetwork } from "./network.js";
import { inRepo } from "./repo-git.js";

type Stub = DurableObjectStub<RepoDO>;

/**
 * Runs the repository's alarm until its detach job is no longer queued or
 * running, moving the object's clock to the job's next run whenever it
 * waits (a back-off), so no step depends on time passing. Returns the
 * job's state, or "unfinished" after `max` alarms.
 */
export async function driveDetach(stub: Stub, max = 500): Promise<string> {
  for (let i = 0; i < max; i++) {
    const state = await inRepo(stub, async (repo) => {
      await repo.alarm();
      const { git } = repo;
      const row = git.context.storage.sql
        .exec<{ state: string; next_run_at: number }>(
          "SELECT state, next_run_at FROM jobs WHERE job_id = 'detach'",
        )
        .toArray()[0];
      const now = git.context.now();
      if (row?.state === "queued" && row.next_run_at > now)
        setOffset(git, now - Date.now() + (row.next_run_at - now));
      return row?.state ?? "missing";
    });
    if (state !== "queued" && state !== "running") return state;
  }
  return "unfinished";
}

/** The detach job's cursor as stored, decoded. */
export const readDetachCursor = (repo: TestRepo) =>
  inRepo(repo.stub, ({ git }) => {
    const bytes = git.jobs.get("detach")?.cursor;
    return bytes ? (JSON.parse(new TextDecoder().decode(bytes)) as DetachCursor) : undefined;
  });

/** Every object in the repository's live packs, sorted, and the networks those packs are under. */
export const liveObjects = (repo: TestRepo) =>
  inRepo(repo.stub, async ({ git }) => {
    const rows = git.context.storage.sql
      .exec<{ pack_id: string; network_id: string }>(
        "SELECT pack_id, network_id FROM packs WHERE state = 'live'",
      )
      .toArray();
    const objects = new Set<string>();
    for (const row of rows) for (const o of await objectsOf(git, row.pack_id)) objects.add(o);
    return {
      objects: [...objects].sort(),
      networks: [...new Set(rows.map((r) => r.network_id))].sort(),
    };
  });

/** Moves `name` from `from` to `to` (hex; null: none) as a ref update would. */
export function moveRef(repo: RepoDO, name: string, from: string | null, to: string | null) {
  const result = repo.git.refStore.commitSync({
    addPacks: [],
    removePacks: [],
    refUpdates: [
      {
        name,
        oldOid: from === null ? null : oidFromHex(from),
        newOid: to === null ? null : oidFromHex(to),
      },
    ],
    expectedVersion: repo.git.refStore.state().version,
  });
  if (!result.ok) throw new Error(`ref update failed: ${JSON.stringify(result)}`);
}

/** `repoId`'s state in the network, or null when it is not a member. */
export const networkMember = (networkId: string, repoId: string) =>
  inNetwork(networkId, (n) => n.status().members.find((m) => m.repoId === repoId)?.state ?? null);
