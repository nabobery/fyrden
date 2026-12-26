import type { Metrics } from "@fyrden/adapters-cloudflare/obs";
import type { createRepo, getRepo, Input, Output } from "@fyrden/api-contract";
import { expiryProblem, type OrgRole, orgRepoRole } from "@fyrden/domain";
import { actingRoleIn, canUseAccount, orgFor } from "../accounts/account.js";
import { accountLimits } from "../accounts/quotas.js";
import { type CallerAuthority, callerAuthority } from "../auth/authority.js";
import { BASE_ROLE } from "../do/OrgDO.js";
import { allocateEpoch } from "../events/epochs.js";
import { DEFAULT_ORG_SHARD } from "../events/read-model.js";
import { type OpContext, OperationError } from "../ops/execute.js";
import { afterPublication } from "../search/published.js";
import { clock, newId } from "../services.js";
import { agentRepoLimits } from "./agent-limits.js";
import {
  agentRepoQuotaError,
  allowedWithRole,
  authorityRevokedError,
  checkNewRepo,
  forgetResolved,
  heldBack,
  INITIAL_BRANCH,
  type NewRepoRow,
  nameTakenError,
  newRepoStatements,
  ownerGoneError,
  type PublishRefusal,
  publishHooks,
  repoQuotaError,
} from "./directory.js";
import { repoOutput } from "./output.js";

/** An expiry a request gives, checked against the clock; null without one. */
export function checkedExpiry(expiresAt: number | undefined): number | null {
  if (expiresAt === undefined) return null;
  const problem = expiryProblem(expiresAt, clock());
  if (problem) throw new OperationError(422, "invalid_expiry", problem);
  return expiresAt;
}

// D1 reports a unique-index violation in the error message.
const UNIQUE_VIOLATION = /UNIQUE constraint failed/i;

/**
 * Creates an empty private repository owned by `owner` (a user, or an
 * organization). Storage first: if the directory insert then fails, the new
 * object is unreachable and empty, never a listed repository without
 * storage.
 */
export async function createRepository(
  env: Env,
  owner: { readonly id: string; readonly handle: string },
  name: string,
  request: {
    readonly actorId: string;
    /** The caller's credential: the repository is published only while it holds. */
    readonly authority: CallerAuthority;
    readonly requestId?: string;
    readonly metrics: Metrics;
    /** The template it will be generated from: it takes no other write until then. */
    readonly templateId?: string;
    /** The description it starts with: absent, null or empty for none. */
    readonly description?: string | null | undefined;
    /** When it is deleted (Unix ms, checked by `checkedExpiry`); null to keep it. */
    readonly expiresAt?: number | null;
    /** The agents acting for the owner, the current one first (its audit row names them). */
    readonly act?: readonly string[];
    /** The agent creating it for its owner, and that agent's limit. */
    readonly createdBy?: NewRepoRow["createdBy"];
  },
): Promise<Output<typeof getRepo>> {
  const { metrics } = request;
  const expiresAt = request.expiresAt ?? null;
  const description = request.description || null;
  metrics.count("do.request", { class: "OrgDO", method: "defaultLabels" });
  const [{ maxRepos }, labels] = await Promise.all([
    accountLimits(env, owner.id, metrics),
    env.ORG.getByName(owner.id).defaultLabels(),
  ]);
  await checkNewRepo(env, owner, name, maxRepos, metrics, request.createdBy);

  const id = newId("rep");
  const networkId = newId("net");
  const epochGen = await allocateEpoch(env.DIRECTORY, id, metrics);
  const storageAt = clock();
  metrics.count("do.request", { class: "RepoDO", method: "initGitStorage" });
  const init = await env.REPO.getByName(id).initGitStorage(
    networkId,
    `refs/heads/${INITIAL_BRANCH}`,
    {
      ownerId: owner.id,
      name,
      visibility: "private",
      epochGen,
      description,
      actor: request.actorId,
    },
    request.templateId,
    labels,
  );
  if (!init.ok) throw new Error(`initializing repository storage failed: ${init.error}`);

  await publishHooks.before?.();
  const now = clock();
  const db = env.DIRECTORY;
  metrics.count("d1.query", { db: "directory", op: "repo_create" }, 4);
  let refused: PublishRefusal | undefined;
  try {
    refused = heldBack(
      await db.batch(
        newRepoStatements(
          db,
          {
            id,
            ownerId: owner.id,
            name,
            networkId,
            orgShard: DEFAULT_ORG_SHARD,
            visibility: "private",
            parentId: null,
            expiresAt,
            now,
            generatingSince: request.templateId === undefined ? null : now,
            createdBy: request.createdBy ?? null,
          },
          {
            actorId: request.actorId,
            ...(request.requestId ? { requestId: request.requestId } : {}),
            action: "repo.create",
            details: { name, owner_id: owner.id },
            ...(request.act && { act: request.act }),
          },
          maxRepos,
          request.authority,
        ),
      ),
      request.createdBy?.maxRepos,
    );
  } catch (error) {
    // Lost a race with another create of the same name.
    if (error instanceof Error && UNIQUE_VIOLATION.test(error.message))
      throw nameTakenError(owner.handle, name);
    throw error;
  }
  // Held back: the new object stays unreachable and empty.
  if (refused !== undefined)
    throw publishRefused(refused, owner.handle, name, maxRepos, request.createdBy?.maxRepos ?? 0);
  // The name may have redirected to another repository here.
  forgetResolved(owner.handle, name);
  await afterPublication(env, { id, shard: DEFAULT_ORG_SHARD, storageAt }, metrics);
  return repoOutput(
    {
      id,
      ownerId: owner.id,
      ownerHandle: owner.handle,
      name,
      networkId,
      visibility: "private",
      createdAt: now,
      nameGen: 0,
      parentId: null,
      isTemplate: false,
      expiresAt,
    },
    { defaultBranch: INITIAL_BRANCH, description, stars: 0 },
  );
}

function publishRefused(
  refused: PublishRefusal,
  handle: string,
  name: string,
  maxRepos: number,
  agentMaxRepos: number,
): OperationError {
  switch (refused) {
    case "authority_revoked":
      return authorityRevokedError();
    case "owner_gone":
      return ownerGoneError(handle);
    case "name_taken":
      return nameTakenError(handle, name);
    case "quota_exceeded":
      return repoQuotaError(handle, maxRepos);
    case "agent_quota_exceeded":
      return agentRepoQuotaError(agentMaxRepos);
  }
}

/** Who makes a new repository, where, and on what terms (see `newRepoFor`). */
export interface NewRepoTerms {
  readonly owner: { readonly id: string; readonly handle: string };
  readonly actorId: string;
  readonly authority: CallerAuthority;
  readonly act?: readonly string[];
  readonly grantId?: string;
  readonly expiresAt: number | null;
  readonly createdBy?: NewRepoRow["createdBy"];
}

/**
 * A new repository (made, forked or generated) in the caller's own account,
 * or in the organization `org`. An agent makes one only acting for a user
 * under a grant: within the rights of every acting agent's owner, expiring
 * after the agents' default unless it says when, and within its own limit.
 */
export async function newRepoFor(
  ctx: OpContext,
  request: {
    readonly org?: string;
    readonly expiresAt: number | undefined;
    /** The repository starts with a commit of the caller's: it must be able to write there. */
    readonly firstCommit?: boolean;
  },
): Promise<NewRepoTerms> {
  const { env, auth } = ctx;
  const agent = auth.principalType === "agent" ? creatingAgent(auth) : undefined;
  const { owner, role } = await destinationOf(ctx, request.org);
  if (
    request.firstCommit &&
    !allowedWithRole(auth, { id: "" }, "contents:write", orgRepoRole(role, BASE_ROLE))
  )
    throw new OperationError(
      403,
      "missing_permission",
      "Generating a repository writes to it: the token needs contents:write, without a repository list.",
    );
  const expiresAt = checkedExpiry(request.expiresAt);
  const authority = callerAuthority(auth);
  if (!agent) return { owner, actorId: auth.principalId, authority, expiresAt };
  const limits = agentRepoLimits(env);
  return {
    owner,
    actorId: agent.id,
    authority,
    act: auth.act,
    grantId: agent.grantId,
    expiresAt: expiresAt ?? clock() + limits.ttlMs,
    createdBy: { agentId: agent.id, maxRepos: limits.maxRepos },
  };
}

function creatingAgent(auth: OpContext["auth"]): { id: string; grantId: string } {
  const [id] = auth.act;
  if (auth.grantId === null || id === undefined)
    throw new OperationError(
      403,
      "forbidden",
      "An agent creates repositories acting for a user, under a delegation grant (exchange its token at /oauth/token).",
    );
  // Its token could never reach the new repository.
  if (auth.repoIds !== null)
    throw new OperationError(
      403,
      "forbidden",
      "A token limited to repositories cannot create repositories (it could not reach the new one).",
    );
  return { id, grantId: auth.grantId };
}

async function destinationOf(
  ctx: OpContext,
  org: string | undefined,
): Promise<{ owner: NewRepoTerms["owner"]; role: OrgRole }> {
  const { env, auth, metrics } = ctx;
  if (org !== undefined) {
    const { role, ...owner } = await orgFor(ctx, org, "repos:create");
    return { owner, role };
  }
  const owner = { id: auth.principalId, handle: auth.principalHandle ?? "" };
  if (auth.principalType !== "agent") return { owner, role: "owner" };
  const role = await actingRoleIn(env, { ...owner, type: "user" }, auth, metrics);
  if (role === null || !canUseAccount(auth, role, "repos:create"))
    throw new OperationError(
      403,
      "forbidden",
      `You may not create repositories for ${owner.handle}.`,
    );
  return { owner, role };
}

/** The `repos.create` operation: a repository of the caller's own (see `newRepoFor`). */
export async function createOwnRepoOperation(
  ctx: OpContext,
  input: Input<typeof createRepo>,
): Promise<Output<typeof createRepo>> {
  const made = await newRepoFor(ctx, { expiresAt: input.expires_at });
  return createRepository(ctx.env, made.owner, input.name, {
    ...made,
    description: input.description,
    requestId: ctx.requestId,
    metrics: ctx.metrics,
  });
}
