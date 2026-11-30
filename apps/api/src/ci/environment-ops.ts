// The deployment environments operations: environments, their deployment
// branch policies, secrets and variables. Each answer is the repository's
// account object's (`OrgDO`); an environment's secrets and variables are kept
// there under its scope (`environmentScope`), beside the repository's.

import type {
  createBranchPolicy,
  createEnvironmentVariable,
  deleteBranchPolicy,
  deleteEnvironment,
  deleteEnvironmentSecret,
  deleteEnvironmentVariable,
  getBranchPolicy,
  getEnvironment,
  getEnvironmentSecret,
  getEnvironmentSecretPublicKey,
  getEnvironmentVariable,
  Input,
  listBranchPolicies,
  listEnvironmentSecrets,
  listEnvironments,
  listEnvironmentVariables,
  Output,
  putEnvironment,
  setEnvironmentSecret,
  updateBranchPolicy,
  updateEnvironmentVariable,
} from "@fyrden/api-contract";
import {
  branchPolicyOf,
  branchPolicyOut,
  deploymentPattern,
  environmentName,
  type RepoPermission,
} from "@fyrden/domain";
import {
  type BranchPolicyItem,
  type EnvironmentItem,
  environmentScope,
} from "../do/org/ci-environments.js";
import { type OpContext, OperationError, statusResult } from "../ops/execute.js";
import type { RepoEntry } from "../repos/directory.js";
import {
  actorOf,
  deliverAudit,
  repoScope,
  secretOut,
  settled,
  variableOut,
} from "./secrets-ops.js";

const iso = (ms: number) => new Date(ms).toISOString();

const environmentOut = (ctx: OpContext, repo: RepoEntry, env: EnvironmentItem) => {
  const path = `${repo.ownerHandle}/${repo.name}`;
  const name = encodeURIComponent(env.name);
  return {
    id: env.generation,
    name: env.name,
    url: `${ctx.requestOrigin}/api/repos/${path}/environments/${name}`,
    html_url: `${ctx.requestOrigin}/${path}/settings/environments/${name}`,
    created_at: iso(env.createdAt),
    updated_at: iso(env.updatedAt),
    protection_rules:
      env.branchPolicy === "all" ? [] : [{ id: env.generation, type: "branch_policy" as const }],
    deployment_branch_policy: branchPolicyOut(env.branchPolicy),
  };
};

const policyOut = (p: BranchPolicyItem) => ({ id: p.id, name: p.pattern, type: p.kind });

/** The repository and the scope of its environment `name`; 404 for a name no environment can have. */
async function environmentScopeOf(
  ctx: OpContext,
  input: { owner: string; repo: string; environment_name: string },
  permission: RepoPermission,
  record = false,
) {
  const parsed = environmentName(input.environment_name);
  if (!parsed)
    throw new OperationError(
      404,
      "environment_not_found",
      `No environment ${input.environment_name} was found.`,
    );
  const scoped = await repoScope(ctx, input.owner, input.repo, permission, record);
  return { ...scoped, scope: environmentScope(scoped.repo.id, parsed.key) };
}

function patternOf(name: string): string {
  const pattern = deploymentPattern(name);
  if (pattern === undefined)
    throw new OperationError(
      422,
      "invalid_branch_policy_name",
      "A name pattern has 1 to 255 characters and no control characters.",
    );
  return pattern;
}

export async function listEnvironmentsOperation(
  ctx: OpContext,
  input: Input<typeof listEnvironments>,
): Promise<Output<typeof listEnvironments>> {
  const { repo, stub } = await repoScope(ctx, input.owner, input.repo, "environments:read");
  const page = settled(await stub.ciEnvironments(repo.id, input.page, input.per_page));
  return {
    total_count: page.total,
    environments: page.items.map((e) => environmentOut(ctx, repo, e)),
  };
}

export async function getEnvironmentOperation(
  ctx: OpContext,
  input: Input<typeof getEnvironment>,
): Promise<Output<typeof getEnvironment>> {
  const { repo, stub } = await repoScope(ctx, input.owner, input.repo, "environments:read");
  return environmentOut(
    ctx,
    repo,
    settled(await stub.ciEnvironment(repo.id, input.environment_name)),
  );
}

export async function putEnvironmentOperation(
  ctx: OpContext,
  input: Input<typeof putEnvironment>,
): Promise<Output<typeof putEnvironment>> {
  const unenforced = [
    (input.wait_timer ?? 0) !== 0 && "wait_timer",
    input.prevent_self_review === true && "prevent_self_review",
    (input.reviewers?.length ?? 0) > 0 && "reviewers",
    input.can_admins_bypass === false && "can_admins_bypass",
  ].filter((f): f is string => f !== false);
  if (unenforced.length > 0)
    throw new OperationError(
      422,
      "unsupported_protection_rule",
      `Fyrden enforces no required reviewers, wait timer or custom rule: ${unenforced.join(", ")} cannot be set. Only the deployment branch policy is kept.`,
    );
  const branchPolicy =
    input.deployment_branch_policy === undefined
      ? undefined
      : branchPolicyOf(input.deployment_branch_policy);
  if (input.deployment_branch_policy !== undefined && branchPolicy === undefined)
    throw new OperationError(
      422,
      "invalid_branch_policy",
      "deployment_branch_policy takes one of protected_branches and custom_branch_policies true and the other false, or null for every ref.",
    );
  const { repo, stub } = await repoScope(ctx, input.owner, input.repo, "environments:write", true);
  const { environment } = settled(
    await stub.ciPutEnvironment(actorOf(ctx), repo.id, input.environment_name, branchPolicy),
  );
  deliverAudit(ctx, stub);
  return environmentOut(ctx, repo, environment);
}

export async function deleteEnvironmentOperation(
  ctx: OpContext,
  input: Input<typeof deleteEnvironment>,
): Promise<Output<typeof deleteEnvironment>> {
  const { repo, stub } = await repoScope(ctx, input.owner, input.repo, "environments:write");
  settled(await stub.ciDeleteEnvironment(actorOf(ctx), repo.id, input.environment_name));
  deliverAudit(ctx, stub);
  return null;
}

export async function listBranchPoliciesOperation(
  ctx: OpContext,
  input: Input<typeof listBranchPolicies>,
): Promise<Output<typeof listBranchPolicies>> {
  const { repo, stub } = await repoScope(ctx, input.owner, input.repo, "environments:read");
  const page = settled(
    await stub.ciBranchPolicies(repo.id, input.environment_name, input.page, input.per_page),
  );
  return { total_count: page.total, branch_policies: page.items.map(policyOut) };
}

export async function createBranchPolicyOperation(
  ctx: OpContext,
  input: Input<typeof createBranchPolicy>,
): Promise<Output<typeof createBranchPolicy>> {
  const pattern = patternOf(input.name);
  const { repo, stub } = await repoScope(ctx, input.owner, input.repo, "environments:write");
  const made = settled(
    await stub.ciCreateBranchPolicy(
      actorOf(ctx),
      repo.id,
      input.environment_name,
      pattern,
      input.type,
    ),
  );
  deliverAudit(ctx, stub);
  return policyOut(made);
}

export async function getBranchPolicyOperation(
  ctx: OpContext,
  input: Input<typeof getBranchPolicy>,
): Promise<Output<typeof getBranchPolicy>> {
  const { repo, stub } = await repoScope(ctx, input.owner, input.repo, "environments:read");
  return policyOut(
    settled(await stub.ciBranchPolicy(repo.id, input.environment_name, input.branch_policy_id)),
  );
}

export async function updateBranchPolicyOperation(
  ctx: OpContext,
  input: Input<typeof updateBranchPolicy>,
): Promise<Output<typeof updateBranchPolicy>> {
  const pattern = patternOf(input.name);
  const { repo, stub } = await repoScope(ctx, input.owner, input.repo, "environments:write");
  const changed = settled(
    await stub.ciUpdateBranchPolicy(
      actorOf(ctx),
      repo.id,
      input.environment_name,
      input.branch_policy_id,
      pattern,
    ),
  );
  deliverAudit(ctx, stub);
  return policyOut(changed);
}

export async function deleteBranchPolicyOperation(
  ctx: OpContext,
  input: Input<typeof deleteBranchPolicy>,
): Promise<Output<typeof deleteBranchPolicy>> {
  const { repo, stub } = await repoScope(ctx, input.owner, input.repo, "environments:write");
  settled(
    await stub.ciDeleteBranchPolicy(
      actorOf(ctx),
      repo.id,
      input.environment_name,
      input.branch_policy_id,
    ),
  );
  deliverAudit(ctx, stub);
  return null;
}

export async function getEnvironmentSecretPublicKeyOperation(
  ctx: OpContext,
  input: Input<typeof getEnvironmentSecretPublicKey>,
): Promise<Output<typeof getEnvironmentSecretPublicKey>> {
  const { stub, scope } = await environmentScopeOf(ctx, input, "secrets:read", true);
  const key = settled(await stub.ciPublicKey(actorOf(ctx), scope));
  deliverAudit(ctx, stub);
  return { key_id: key.keyId, key: key.key };
}

export async function listEnvironmentSecretsOperation(
  ctx: OpContext,
  input: Input<typeof listEnvironmentSecrets>,
): Promise<Output<typeof listEnvironmentSecrets>> {
  const { stub, scope } = await environmentScopeOf(ctx, input, "secrets:read");
  const page = settled(await stub.ciSecrets(scope, input.page, input.per_page));
  return { total_count: page.total, secrets: page.items.map(secretOut) };
}

export async function getEnvironmentSecretOperation(
  ctx: OpContext,
  input: Input<typeof getEnvironmentSecret>,
): Promise<Output<typeof getEnvironmentSecret>> {
  const { stub, scope } = await environmentScopeOf(ctx, input, "secrets:read");
  return secretOut(settled(await stub.ciSecret(scope, input.secret_name)));
}

export async function setEnvironmentSecretOperation(
  ctx: OpContext,
  input: Input<typeof setEnvironmentSecret>,
) {
  const { stub, scope } = await environmentScopeOf(ctx, input, "secrets:write", true);
  const { created } = settled(
    await stub.ciSetSecret({
      actor: actorOf(ctx),
      scope,
      name: input.secret_name,
      keyId: input.key_id,
      encryptedValue: input.encrypted_value,
    }),
  );
  deliverAudit(ctx, stub);
  return statusResult(created ? 201 : 204, null);
}

export async function deleteEnvironmentSecretOperation(
  ctx: OpContext,
  input: Input<typeof deleteEnvironmentSecret>,
): Promise<Output<typeof deleteEnvironmentSecret>> {
  const { stub, scope } = await environmentScopeOf(ctx, input, "secrets:write");
  settled(await stub.ciDelete(actorOf(ctx), "secret", scope, input.secret_name));
  deliverAudit(ctx, stub);
  return null;
}

export async function listEnvironmentVariablesOperation(
  ctx: OpContext,
  input: Input<typeof listEnvironmentVariables>,
): Promise<Output<typeof listEnvironmentVariables>> {
  const { stub, scope } = await environmentScopeOf(ctx, input, "variables:read");
  const page = settled(await stub.ciVariables(scope, input.page, input.per_page));
  return { total_count: page.total, variables: page.items.map(variableOut) };
}

export async function createEnvironmentVariableOperation(
  ctx: OpContext,
  input: Input<typeof createEnvironmentVariable>,
): Promise<Output<typeof createEnvironmentVariable>> {
  const { stub, scope } = await environmentScopeOf(ctx, input, "variables:write", true);
  settled(
    await stub.ciCreateVariable({
      actor: actorOf(ctx),
      scope,
      name: input.name,
      value: input.value,
    }),
  );
  deliverAudit(ctx, stub);
  return null;
}

export async function getEnvironmentVariableOperation(
  ctx: OpContext,
  input: Input<typeof getEnvironmentVariable>,
): Promise<Output<typeof getEnvironmentVariable>> {
  const { stub, scope } = await environmentScopeOf(ctx, input, "variables:read");
  return variableOut(settled(await stub.ciVariable(scope, input.name)));
}

export async function updateEnvironmentVariableOperation(
  ctx: OpContext,
  input: Input<typeof updateEnvironmentVariable>,
): Promise<Output<typeof updateEnvironmentVariable>> {
  const { stub, scope } = await environmentScopeOf(ctx, input, "variables:write");
  settled(
    await stub.ciUpdateVariable({
      actor: actorOf(ctx),
      scope,
      name: input.name,
      ...(input.value !== undefined && { value: input.value }),
    }),
  );
  deliverAudit(ctx, stub);
  return null;
}

export async function deleteEnvironmentVariableOperation(
  ctx: OpContext,
  input: Input<typeof deleteEnvironmentVariable>,
): Promise<Output<typeof deleteEnvironmentVariable>> {
  const { stub, scope } = await environmentScopeOf(ctx, input, "variables:write");
  settled(await stub.ciDelete(actorOf(ctx), "variable", scope, input.name));
  deliverAudit(ctx, stub);
  return null;
}
