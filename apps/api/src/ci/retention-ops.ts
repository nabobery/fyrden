import type {
  deleteOrgRetention,
  deleteRepoRetention,
  getOrgRetention,
  getRepoRetention,
  Input,
  Output,
  setOrgRetention,
  setRepoRetention,
} from "@fyrden/api-contract";
import { invalidateChange } from "../accounts/account.js";
import type { RetentionSetting } from "../do/org/ci-retention.js";
import type { OpContext } from "../ops/execute.js";
import { actorOf, deliverAudit, orgScope, repoScope, settled } from "./secrets-ops.js";

const ORG = "org";

/**
 * After a change: the repositories it reaches (`repos`, or all of the
 * account's) pull the snapshot carrying the new values now, as after an ACL
 * change; best effort, the snapshot's window bounds a lost notice.
 */
function tellRepos(
  ctx: OpContext,
  accountId: string,
  setting: RetentionSetting,
  repos?: readonly string[],
): void {
  if (!setting.acl) return;
  ctx.waitUntil(
    invalidateChange(
      ctx.env,
      accountId,
      { ok: true, changed: true, ...setting.acl, ...(repos && { repos }) },
      ctx.metrics,
    ),
  );
}

const retentionOut = (r: RetentionSetting) => ({
  days: r.days,
  maximum_allowed_days: r.maximum,
  inherited: r.inherited,
});

export async function getRepoRetentionOperation(
  ctx: OpContext,
  input: Input<typeof getRepoRetention>,
): Promise<Output<typeof getRepoRetention>> {
  const { repo, stub } = await repoScope(ctx, input.owner, input.repo, "administration:read", true);
  return retentionOut(settled(await stub.ciRetention(repo.id)));
}

export async function setRepoRetentionOperation(
  ctx: OpContext,
  input: Input<typeof setRepoRetention>,
): Promise<Output<typeof setRepoRetention>> {
  const { repo, stub } = await repoScope(
    ctx,
    input.owner,
    input.repo,
    "administration:write",
    true,
  );
  const set = settled(await stub.ciSetRetention(actorOf(ctx), repo.id, input.days));
  tellRepos(ctx, repo.ownerId, set, [repo.id]);
  deliverAudit(ctx, stub);
  return null;
}

export async function deleteRepoRetentionOperation(
  ctx: OpContext,
  input: Input<typeof deleteRepoRetention>,
): Promise<Output<typeof deleteRepoRetention>> {
  const { repo, stub } = await repoScope(
    ctx,
    input.owner,
    input.repo,
    "administration:write",
    true,
  );
  const cleared = settled(await stub.ciClearRetention(actorOf(ctx), repo.id));
  tellRepos(ctx, repo.ownerId, cleared, [repo.id]);
  deliverAudit(ctx, stub);
  return null;
}

export async function getOrgRetentionOperation(
  ctx: OpContext,
  input: Input<typeof getOrgRetention>,
): Promise<Output<typeof getOrgRetention>> {
  const { stub } = await orgScope(ctx, input.org, "organization_administration:read");
  return retentionOut(settled(await stub.ciRetention(ORG)));
}

export async function setOrgRetentionOperation(
  ctx: OpContext,
  input: Input<typeof setOrgRetention>,
): Promise<Output<typeof setOrgRetention>> {
  const { org, stub } = await orgScope(ctx, input.org, "organization_administration:write");
  const set = settled(await stub.ciSetRetention(actorOf(ctx), ORG, input.days));
  tellRepos(ctx, org.id, set);
  deliverAudit(ctx, stub);
  return null;
}

export async function deleteOrgRetentionOperation(
  ctx: OpContext,
  input: Input<typeof deleteOrgRetention>,
): Promise<Output<typeof deleteOrgRetention>> {
  const { org, stub } = await orgScope(ctx, input.org, "organization_administration:write");
  const cleared = settled(await stub.ciClearRetention(actorOf(ctx), ORG));
  tellRepos(ctx, org.id, cleared);
  deliverAudit(ctx, stub);
  return null;
}
