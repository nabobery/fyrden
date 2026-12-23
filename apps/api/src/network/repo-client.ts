import type { Metrics } from "@fyrden/adapters-cloudflare/obs";
import type { DetachHooks, DetachNotifyStep } from "./detach.js";

/*
 * How a repository object reaches its fork network's object: for the
 * orphan sweep's gate, and to report a finished detach; and the network's
 * other members, from the directory. (Its claims given up as it retires
 * packs go through `ClaimReleases`.)
 */

/** Whether `repoId` may sweep its network's pack prefix alone (the network object answers from its membership). */
export function soleNetworkMember(env: Env, networkId: string, repoId: string): Promise<boolean> {
  return env.NETWORK.getByName(networkId).isSoleMember(repoId);
}

/**
 * The ids of the other active repositories of `repoId`'s fork network (as
 * the directory has it now), after `after`, at most `limit`, in id order.
 */
export async function networkMembersAfter(
  env: Env,
  repoId: string,
  after: string,
  limit: number,
  metrics?: Metrics,
): Promise<string[]> {
  metrics?.count("d1.query", { db: "directory", op: "network_members" });
  const { results } = await env.DIRECTORY.withSession("first-primary")
    .prepare(
      `SELECT r.id FROM repos r JOIN repos me ON me.id = ?1
       WHERE r.network_id = me.network_id AND r.id <> ?1 AND r.state = 'active' AND r.id > ?2
       ORDER BY r.id LIMIT ?3`,
    )
    .bind(repoId, after, limit)
    .all<{ id: string }>();
  return results.map((r) => r.id);
}

/** After a detach swapped: the old network records it, the new one takes it as root, the directory follows. */
export function detachNotifier(
  env: Env,
  repoId: () => string,
  hooks: () => DetachHooks = () => ({}),
): (oldNetworkId: string, newNetworkId: string) => Promise<void> {
  return async (oldNetworkId, newNetworkId) => {
    const id = repoId();
    const step = async (name: DetachNotifyStep, call: () => Promise<unknown>) => {
      await hooks().onNotify?.(name, "before");
      await call();
      await hooks().onNotify?.(name, "after");
    };
    await step("register_root", () =>
      env.NETWORK.getByName(newNetworkId).registerRoot({ networkId: newNetworkId, repoId: id }),
    );
    await step("complete_detach", () =>
      env.NETWORK.getByName(oldNetworkId).completeDetach({ networkId: oldNetworkId, repoId: id }),
    );
    await step("directory", () =>
      env.DIRECTORY.prepare("UPDATE repos SET network_id = ?, updated_at = ? WHERE id = ?")
        .bind(newNetworkId, Date.now(), id)
        .run(),
    );
  };
}
