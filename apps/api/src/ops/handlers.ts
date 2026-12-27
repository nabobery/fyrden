import { auditStatement } from "@fyrden/adapters-cloudflare/auth";
import type { Metrics } from "@fyrden/adapters-cloudflare/obs";
import { principalTypeOf, REPO_ROLES, type RepoRole } from "@fyrden/domain";
import {
  createAgentOperation,
  createAgentTokenOperation,
  disableAgentOperation,
  getAgentOperation,
  listAgentsOperation,
  listAgentTokensOperation,
  revokeAgentTokenOperation,
} from "../accounts/agents.js";
import {
  createGrantOperation,
  listGrantsOperation,
  revokeGrantOperation,
} from "../accounts/delegation.js";
import { deleteUserOperation } from "../accounts/deletion.js";
import {
  addUserEmailsOperation,
  confirmUserEmailOperation,
  deleteUserEmailsOperation,
  getNotificationSettingsOperation,
  listUserEmailsOperation,
  requestUserEmailConfirmationOperation,
  setNotificationSettingsOperation,
} from "../accounts/emails.js";
import { getOrgExportOperation, startOrgExportOperation } from "../accounts/exports.js";
import {
  createTeamOperation,
  listCollaboratorsOperation,
  listTeamsOperation,
  removeCollaboratorOperation,
  removeTeamMembershipOperation,
  removeTeamRepoOperation,
  setCollaboratorOperation,
  setTeamMembershipOperation,
  setTeamRepoOperation,
} from "../accounts/grants.js";
import { handleFree } from "../accounts/handles.js";
import { suspendUserOperation, unsuspendUserOperation } from "../accounts/lifecycle.js";
import { createOrgRepoOperation, listOrgReposOperation } from "../accounts/org-repos.js";
import {
  addOrgOwnerOperation,
  createOrgOperation,
  listMembersOperation,
  removeMembershipOperation,
  setMembershipOperation,
  updateOrgOperation,
} from "../accounts/orgs.js";
import { deleteUserPasskeyOperation, listUserPasskeysOperation } from "../accounts/passkeys.js";
import {
  getOrgQuotaOperation,
  getUserQuotaOperation,
  setQuotaOperation,
} from "../accounts/quotas.js";
import {
  createSshSigningKeyOperation,
  deleteSshSigningKeyOperation,
  getSshSigningKeyOperation,
  listSshSigningKeysOperation,
} from "../accounts/signing-keys.js";
import {
  createGitTokenOperation,
  createUserTokenOperation,
  listUserTokensOperation,
  mintAs,
  revokeUserTokenOperation,
} from "../accounts/tokens.js";
import { listUserOrgsOperation } from "../accounts/user-orgs.js";
import {
  createBranchPolicyOperation,
  createEnvironmentVariableOperation,
  deleteBranchPolicyOperation,
  deleteEnvironmentOperation,
  deleteEnvironmentSecretOperation,
  deleteEnvironmentVariableOperation,
  getBranchPolicyOperation,
  getEnvironmentOperation,
  getEnvironmentSecretOperation,
  getEnvironmentSecretPublicKeyOperation,
  getEnvironmentVariableOperation,
  listBranchPoliciesOperation,
  listEnvironmentSecretsOperation,
  listEnvironmentsOperation,
  listEnvironmentVariablesOperation,
  putEnvironmentOperation,
  setEnvironmentSecretOperation,
  updateBranchPolicyOperation,
  updateEnvironmentVariableOperation,
} from "../ci/environment-ops.js";
import {
  deleteOrgRetentionOperation,
  deleteRepoRetentionOperation,
  getOrgRetentionOperation,
  getRepoRetentionOperation,
  setOrgRetentionOperation,
  setRepoRetentionOperation,
} from "../ci/retention-ops.js";
import {
  addOrgSecretRepoOperation,
  addOrgVariableRepoOperation,
  createOrgVariableOperation,
  createRepoVariableOperation,
  deleteOrgSecretOperation,
  deleteOrgVariableOperation,
  deleteRepoSecretOperation,
  deleteRepoVariableOperation,
  getCiDataKeyOperation,
  getOrgSecretOperation,
  getOrgSecretPublicKeyOperation,
  getOrgVariableOperation,
  getRepoSecretOperation,
  getRepoSecretPublicKeyOperation,
  getRepoVariableOperation,
  listOrgSecretReposOperation,
  listOrgSecretsOperation,
  listOrgVariableReposOperation,
  listOrgVariablesOperation,
  listRepoOrgSecretsOperation,
  listRepoOrgVariablesOperation,
  listRepoSecretsOperation,
  listRepoVariablesOperation,
  removeOrgSecretRepoOperation,
  removeOrgVariableRepoOperation,
  replaceCiDataKeyOperation,
  rewrapCiSecretsOperation,
  setOrgSecretOperation,
  setOrgSecretReposOperation,
  setOrgVariableReposOperation,
  setRepoSecretOperation,
  updateOrgVariableOperation,
  updateRepoVariableOperation,
} from "../ci/secrets-ops.js";
import { getCostReportOperation, getOrgCostsOperation } from "../costs/report.js";
import { repairEffectsOperation } from "../effects/repair.js";
import {
  ackFeedItemOperation,
  getFeedDigestOperation,
  getFeedOperation,
  syncFeedOperation,
} from "../feed/operations.js";
import {
  abortUploadSession,
  completeUploadSession,
  createUploadSession,
  getUploadSession,
} from "../git/chunked/operations.js";
import { getRepoImport, startImport } from "../git/import/operations.js";
import { issueLiveTicketOperation } from "../live/routes.js";
import { forkRepoOperation, listForksOperation } from "../network/operations.js";
import {
  deleteNotificationThreadSubscriptionOperation,
  getNotificationThreadOperation,
  getNotificationThreadSubscriptionOperation,
  listNotificationsOperation,
  listRepoNotificationsOperation,
  markNotificationsReadOperation,
  markNotificationThreadDoneOperation,
  markNotificationThreadReadOperation,
  markRepoNotificationsReadOperation,
  setNotificationThreadSubscriptionOperation,
} from "../notifications/operations.js";
import { replayFailedEventsOperation } from "../queues/events-replay.js";
import {
  getReadModelExportOperation,
  getReadModelExportPageOperation,
  handshakeReadModelOperation,
  pauseReadModelOperation,
  resumeReadModelOperation,
} from "../read-model/operations.js";
import {
  beginReadModelRecoveryOperation,
  getReadModelRecoveryOperation,
  stepReadModelRecoveryOperation,
} from "../read-model/recovery-operations.js";
import {
  deleteRepoActionBindingOperation,
  getRepoActionsAccessOperation,
  listRepoActionBindingsOperation,
  setRepoActionsAccessOperation,
} from "../repos/actions-access.js";
import { listRepoAuditOperation } from "../repos/audit.js";
import {
  compareCommitsOperation,
  getArchiveOperation,
  getBlameOperation,
  getBranchOperation,
  getCodeOwnersErrorsOperation,
  getCommitOperation,
  getContentsOperation,
  getReadmeOperation,
  getRootContentsOperation,
  getTreeOperation,
  listBranchesOperation,
  listCommitFilesOperation,
  listCommitsOperation,
  listCompareFilesOperation,
  listPathsOperation,
  listTagsOperation,
} from "../repos/browse.js";
import {
  createCommentOperation,
  deleteCommentOperation,
  getCommentOperation,
  listCommentsOperation,
  updateCommentOperation,
} from "../repos/comments.js";
import { createOwnRepoOperation } from "../repos/create.js";
import { deleteRepoOperation, deleteReposOperation } from "../repos/delete.js";
import {
  authorizeWithRole,
  defaultBranchOf,
  ownListable,
  resolveRepo,
} from "../repos/directory.js";
import {
  createFileCommitOperation,
  deleteContentsOperation,
  putContentsOperation,
} from "../repos/file-writes.js";
import { generateRepoOperation } from "../repos/generate.js";
import {
  createHookOperation,
  deleteHookOperation,
  dropPreviousHookSecretOperation,
  getHookDeliveryOperation,
  getHookOperation,
  listHookDeliveriesOperation,
  listHooksOperation,
  pingHookOperation,
  redeliverHookDeliveryOperation,
  resealHookSecretsOperation,
  rotateHookSecretOperation,
  updateHookOperation,
} from "../repos/hooks.js";
import {
  createIssueOperation,
  deleteIssueOperation,
  getIssueOperation,
  listIssueReferencesOperation,
  listIssuesOperation,
  lockIssueOperation,
  unlockIssueOperation,
  updateIssueOperation,
} from "../repos/issues.js";
import {
  addAssigneesOperation,
  addIssueLabelsOperation,
  clearIssueLabelsOperation,
  copyDefaultLabelsOperation,
  createLabelOperation,
  deleteLabelOperation,
  getDefaultLabelsOperation,
  getLabelOperation,
  listIssueLabelsOperation,
  listLabelsOperation,
  removeAssigneesOperation,
  removeIssueLabelOperation,
  setDefaultLabelsOperation,
  setIssueLabelsOperation,
  updateLabelOperation,
} from "../repos/labels.js";
import { listAccountRepos } from "../repos/listing.js";
import { clearMaintenanceStopOperation, getMaintenanceOperation } from "../repos/maintenance.js";
import {
  createMilestoneOperation,
  deleteMilestoneOperation,
  getMilestoneOperation,
  listMilestonesOperation,
  updateMilestoneOperation,
} from "../repos/milestones.js";
import { networkSource, repoOutput, starCounts, visibleParents } from "../repos/output.js";
import { getPullStatusOperation } from "../repos/pull-status.js";
import {
  createPullOperation,
  getPullConflictsOperation,
  getPullOperation,
  getPullRequiredChecksOperation,
  listPullCommitsOperation,
  listPullFilesOperation,
  listPullsOperation,
  mergePullOperation,
  resolvePullConflictsOperation,
  updatePullBranchOperation,
  updatePullOperation,
} from "../repos/pulls.js";
import {
  createCommentReactionOperation,
  createIssueReactionOperation,
  createReviewCommentReactionOperation,
  deleteCommentReactionOperation,
  deleteIssueReactionOperation,
  deleteReviewCommentReactionOperation,
  listCommentReactionsOperation,
  listIssueReactionsOperation,
  listReviewCommentReactionsOperation,
} from "../repos/reactions.js";
import { createRefOperation, deleteRefOperation } from "../repos/ref-writes.js";
import {
  abortAssetUploadOperation,
  completeAssetUploadOperation,
  createAssetUploadOperation,
  deleteReleaseAssetOperation,
  getReleaseAssetOperation,
  getRetainedAssetsOperation,
  purgeRetainedAssetsOperation,
} from "../repos/release-assets.js";
import {
  createReleaseOperation,
  deleteReleaseOperation,
  getLatestReleaseOperation,
  getReleaseByTagOperation,
  getReleaseOperation,
  listReleasesOperation,
  updateReleaseOperation,
} from "../repos/releases.js";
import {
  applySuggestionsOperation,
  createReviewCommentOperation,
  deleteReviewCommentOperation,
  getReviewCommentOperation,
  listReviewCommentsOperation,
  listReviewThreadsOperation,
  resolveReviewThreadOperation,
  unresolveReviewThreadOperation,
  updateReviewCommentOperation,
} from "../repos/review-comments.js";
import {
  createReviewOperation,
  dismissReviewOperation,
  getPullCodeOwnersOperation,
  getReviewOperation,
  listRequestedReviewersOperation,
  listReviewsOperation,
  removeRequestedReviewersOperation,
  requestReviewersOperation,
  requestTeamReviewersOperation,
} from "../repos/reviews.js";
import {
  createRulesetOperation,
  deleteRulesetOperation,
  getRulesetOperation,
  listRuleSuitesOperation,
  listRulesetsOperation,
  updateRulesetOperation,
} from "../repos/rulesets.js";
import {
  deleteWorkflowRunArtifactOperation,
  getWorkflowRunArtifactOperation,
  listWorkflowRunArtifactsOperation,
} from "../repos/run-artifacts.js";
import { issueJobLogTicketOperation, readJobLogOperation } from "../repos/run-logs.js";
import {
  approveWorkflowRunOperation,
  cancelWorkflowRunOperation,
  dispatchWorkflowOperation,
  forceCancelWorkflowRunOperation,
  getWorkflowRunGraphOperation,
  getWorkflowRunJobOperation,
  getWorkflowRunOperation,
  listRunsOfWorkflowOperation,
  listWorkflowRunJobsOperation,
  listWorkflowRunsOperation,
  listWorkflowsOperation,
  rerunWorkflowRunOperation,
} from "../repos/runs.js";
import {
  abortStackLandOperation,
  getStackLandOperation,
  getStackOperation,
  getStackSummaryOperation,
  landStackOperation,
} from "../repos/stacks.js";
import { listStarredOperation, starRepoOperation, unstarRepoOperation } from "../repos/stars.js";
import {
  createStatusOperation,
  getCombinedStatusOperation,
  listCheckRunsOperation,
  listStatusesOperation,
} from "../repos/statuses.js";
import {
  deleteThreadSubscriptionOperation,
  getThreadSubscriptionOperation,
  setThreadSubscriptionOperation,
} from "../repos/thread-subscriptions.js";
import { transferRepoOperation } from "../repos/transfer.js";
import { updateRepoOperation } from "../repos/update.js";
import { setRepoVisibilityOperation } from "../repos/visibility.js";
import {
  deleteRepoSubscriptionOperation,
  getRepoSubscriptionOperation,
  listSubscriptionsOperation,
  setRepoSubscriptionOperation,
} from "../repos/watching.js";
import {
  advanceRestoreGenerationOperation,
  getRestoreNetworkGcOperation,
  getRestoreReconciliationOperation,
  pauseRestoreNetworkGcOperation,
  resumeRestoreNetworkGcOperation,
} from "../restore/operations.js";
import {
  addRunnerRepoOperation,
  cancelRunnerRegistrationTokensOperation,
  createRunnerRegistrationTokenOperation,
  deleteRunnerOperation,
  getRunnerOperation,
  listRunnersOperation,
  removeRunnerRepoOperation,
  updateRunnerAccessOperation,
} from "../runner/operations.js";
import { backfillSearchOperation, setSearchIndexingOperation } from "../search/backfill.js";
import {
  checkSearchIndexOperation,
  rebuildSearchIndexOperation,
} from "../search/index-operations.js";
import { searchIssuesOperation, searchRepositoriesOperation } from "../search/operations.js";
import { getSearchStatusOperation } from "../search/status.js";
import { clock, newId } from "../services.js";
import { platformKeys } from "../signing/platform-key.js";
import { type Handlers, OperationError } from "./execute.js";

const DAY_MS = 24 * 60 * 60 * 1000;

// D1 reports a unique-index violation in the error message.
const UNIQUE_VIOLATION = /UNIQUE constraint failed/i;

async function actChainOf(
  env: Env,
  act: readonly string[],
  metrics: Metrics,
): Promise<{ id: string; handle: string | null }[]> {
  if (act.length === 0) return [];
  metrics.count("d1.query", { db: "directory", op: "act_handles" });
  const { results } = await env.DIRECTORY.prepare(
    "SELECT id, handle FROM principals WHERE id IN (SELECT value FROM json_each(?))",
  )
    .bind(JSON.stringify(act))
    .all<{ id: string; handle: string | null }>();
  return act.map((id) => ({ id, handle: results.find((r) => r.id === id)?.handle ?? null }));
}

export const handlers: Handlers = {
  "meta.whoami": async ({ env, auth, metrics }) => ({
    id: auth.principalId,
    // A delegated token's principal is the user acted for; its type is the agent's.
    type: auth.act.length > 0 ? (principalTypeOf(auth.principalId) ?? "user") : auth.principalType,
    handle: auth.principalHandle,
    is_instance_admin: auth.isInstanceAdmin,
    act: await actChainOf(env, auth.act, metrics),
    token: {
      id: auth.id,
      type: auth.type,
      scopes: auth.scopes,
      expires_at: auth.expiresAt,
      grant_id: auth.grantId,
    },
  }),

  "users.orgs.list": listUserOrgsOperation,
  "users.tokens.list": listUserTokensOperation,
  "users.tokens.create": createUserTokenOperation,
  "users.git_tokens.create": createGitTokenOperation,
  "users.tokens.revoke": revokeUserTokenOperation,
  "orgs.update": updateOrgOperation,
  "agents.create": createAgentOperation,
  "agents.list": listAgentsOperation,
  "agents.get": getAgentOperation,
  "agents.disable": disableAgentOperation,
  "agents.tokens.create": createAgentTokenOperation,
  "agents.tokens.list": listAgentTokensOperation,
  "agents.tokens.revoke": revokeAgentTokenOperation,
  "grants.create": createGrantOperation,
  "grants.list": listGrantsOperation,
  "grants.revoke": revokeGrantOperation,

  "meta.signing_keys.list": async ({ env }) => ({
    keys: (await platformKeys(env)).map((k) => ({
      key_id: k.fingerprint,
      key: k.key,
      current: k.current,
    })),
  }),

  "users.ssh_signing_keys.list": listSshSigningKeysOperation,
  "users.ssh_signing_keys.create": createSshSigningKeyOperation,
  "users.ssh_signing_keys.get": getSshSigningKeyOperation,
  "users.ssh_signing_keys.delete": deleteSshSigningKeyOperation,

  "admin.users.create": async ({ env, auth, requestId, metrics }, { handle }) => {
    const db = env.DIRECTORY;
    const id = newId("usr");
    const now = clock();
    metrics.count("d1.query", { db: "directory", op: "user_create" }, 2);
    let created: D1Result | undefined;
    try {
      // The user and its audit row are written together or not at all; never with a handle a
      // deletion still holds.
      [created] = await db.batch([
        db
          .prepare(
            `INSERT INTO principals (id, type, handle, created_at)
             SELECT ?1, 'user', ?2, ?3 WHERE ${handleFree("?2", "?3")}`,
          )
          .bind(id, handle, now),
        auditStatement(
          db,
          now,
          { actorId: auth.principalId, requestId },
          "user.create",
          id,
          { handle },
          "principals",
        ),
      ]);
    } catch (error) {
      // Handles are unique ignoring case, across users, orgs and agents.
      if (error instanceof Error && UNIQUE_VIOLATION.test(error.message))
        throw new OperationError(409, "handle_taken", `The handle ${handle} is already taken.`);
      throw error;
    }
    if ((created?.meta.changes ?? 0) === 0)
      throw new OperationError(409, "handle_taken", `The handle ${handle} is already taken.`);
    return { id, handle, type: "user" as const, created_at: now };
  },

  "admin.users.suspend": suspendUserOperation,
  "admin.users.delete": deleteUserOperation,
  "admin.users.unsuspend": unsuspendUserOperation,

  "admin.tokens.create": async (ctx, input) => {
    const { env, auth, requestId, metrics } = ctx;
    // The primary: a user created a moment ago must be found.
    metrics.count("d1.query", { db: "directory", op: "user_lookup" });
    const user = await env.DIRECTORY.withSession("first-primary")
      .prepare("SELECT type, disabled_at FROM principals WHERE id = ?")
      .bind(input.user_id)
      .first<{ type: string; disabled_at: number | null }>();
    if (user?.type !== "user")
      throw new OperationError(404, "user_not_found", `No user has the id ${input.user_id}.`);
    if (user.disabled_at !== null)
      throw new OperationError(409, "user_disabled", "The user is disabled.");

    const minted = await mintAs(
      ctx,
      {
        principalId: input.user_id,
        type: input.type,
        scopes: input.scopes,
        ttlMs: input.expires_in_days * DAY_MS,
        audit: { actorId: auth.principalId, requestId },
      },
      () => new OperationError(409, "user_disabled", "The user is disabled."),
      "provision",
    );
    return {
      id: minted.id,
      token: minted.token,
      type: input.type,
      user_id: input.user_id,
      scopes: input.scopes,
      expires_at: minted.expiresAt,
    };
  },

  "repos.create": createOwnRepoOperation,

  // A user's own repositories: it administers them all.
  "repos.list": async ({ env, auth, metrics }, { per_page, cursor }) =>
    listAccountRepos(
      env,
      auth,
      { id: auth.principalId, role: "admin" },
      { perPage: per_page, cursor },
      metrics,
      // An agent of another owner acting for the user sees only what its owner's role allows.
      await ownListable(env, auth, metrics),
    ),

  "repos.get": async ({ env, auth, metrics, publicReads }, { owner, repo }) => {
    const entry = await resolveRepo(env, owner, repo, { metrics });
    // Missing and not visible look the same, so private names do not leak.
    const decision =
      entry &&
      (await authorizeWithRole(env, auth, entry, "metadata:read", metrics, {
        publicRead: publicReads,
      }));
    if (!entry || !decision?.allowed)
      throw new OperationError(404, "repo_not_found", `No repository ${owner}/${repo} was found.`);
    const { role } = decision;
    // HEAD is the repository object's (an import or a fork sets it from its source).
    metrics.count("do.request", { class: "RepoDO", method: "details" });
    const details = await env.REPO.getByName(entry.id).details();
    const [parents, stars, source] = await Promise.all([
      visibleParents(env, auth, [entry], metrics),
      starCounts(env.DIRECTORY.withSession(), [entry.id], metrics),
      networkSource(env, auth, entry, metrics),
    ]);
    const atLeast = (r: RepoRole) =>
      role !== null && REPO_ROLES.indexOf(role) >= REPO_ROLES.indexOf(r);
    // The object's visibility: a cached entry's may be older.
    const visibility = details.visibility ?? entry.visibility;
    return {
      ...repoOutput(
        { ...entry, visibility },
        {
          defaultBranch: defaultBranchOf(details.headTarget),
          description: details.description,
          parentVisible: parents.has(entry.parentId ?? ""),
          stars: stars.get(entry.id) ?? 0,
        },
      ),
      source_id: source,
      permissions: {
        admin: atLeast("admin"),
        maintain: atLeast("maintain"),
        push: atLeast("write"),
        triage: atLeast("triage"),
        pull: atLeast("read") || visibility === "public",
      },
    };
  },

  "repos.update": updateRepoOperation,
  "repos.visibility.set": setRepoVisibilityOperation,
  "repos.audit.list": listRepoAuditOperation,
  "repos.delete": deleteRepoOperation,
  "repos.delete_many": deleteReposOperation,

  "admin.orgs.create": createOrgOperation,
  "admin.orgs.owners.add": addOrgOwnerOperation,
  "orgs.memberships.set": setMembershipOperation,
  "orgs.memberships.remove": removeMembershipOperation,
  "orgs.members.list": listMembersOperation,
  "orgs.repos.create": createOrgRepoOperation,
  "orgs.repos.list": listOrgReposOperation,
  "repos.collaborators.set": setCollaboratorOperation,
  "repos.collaborators.remove": removeCollaboratorOperation,
  "repos.collaborators.list": listCollaboratorsOperation,
  "orgs.teams.create": createTeamOperation,
  "orgs.teams.list": listTeamsOperation,
  "orgs.teams.memberships.set": setTeamMembershipOperation,
  "orgs.teams.memberships.remove": removeTeamMembershipOperation,
  "orgs.teams.repos.set": setTeamRepoOperation,
  "orgs.teams.repos.remove": removeTeamRepoOperation,

  "orgs.runners.registration_tokens.create": createRunnerRegistrationTokenOperation,
  "orgs.runners.registration_tokens.cancel": cancelRunnerRegistrationTokensOperation,
  "orgs.runners.list": listRunnersOperation,
  "orgs.runners.get": getRunnerOperation,
  "orgs.runners.access.update": updateRunnerAccessOperation,
  "orgs.runners.repositories.add": addRunnerRepoOperation,
  "orgs.runners.repositories.remove": removeRunnerRepoOperation,
  "orgs.runners.delete": deleteRunnerOperation,

  "repos.fork": forkRepoOperation,
  "repos.forks.list": listForksOperation,
  "repos.generate": generateRepoOperation,
  "repos.transfer": transferRepoOperation,

  "repos.rulesets.list": listRulesetsOperation,
  "repos.rulesets.rule_suites.list": listRuleSuitesOperation,
  "repos.rulesets.get": getRulesetOperation,
  "repos.rulesets.create": createRulesetOperation,
  "repos.rulesets.update": updateRulesetOperation,
  "repos.rulesets.delete": deleteRulesetOperation,

  "pulls.list": listPullsOperation,
  "pulls.create": createPullOperation,
  "pulls.get": getPullOperation,
  "pulls.update": updatePullOperation,
  "repos.hooks.list": listHooksOperation,
  "repos.hooks.get": getHookOperation,
  "repos.hooks.create": createHookOperation,
  "repos.hooks.update": updateHookOperation,
  "repos.hooks.delete": deleteHookOperation,
  "repos.hooks.pings.create": pingHookOperation,
  "repos.hooks.secret.rotate": rotateHookSecretOperation,
  "repos.hooks.secret.drop": dropPreviousHookSecretOperation,
  "repos.hooks.deliveries.list": listHookDeliveriesOperation,
  "repos.hooks.deliveries.get": getHookDeliveryOperation,
  "repos.hooks.deliveries.redeliver": redeliverHookDeliveryOperation,
  "admin.webhooks.reseal": resealHookSecretsOperation,
  "repos.actions.secrets.public_key": getRepoSecretPublicKeyOperation,
  "repos.actions.secrets.list": listRepoSecretsOperation,
  "repos.actions.secrets.get": getRepoSecretOperation,
  "repos.actions.secrets.set": setRepoSecretOperation,
  "repos.actions.secrets.delete": deleteRepoSecretOperation,
  "repos.actions.access.get": getRepoActionsAccessOperation,
  "repos.actions.access.set": setRepoActionsAccessOperation,
  "repos.actions.bindings.list": listRepoActionBindingsOperation,
  "repos.actions.bindings.delete": deleteRepoActionBindingOperation,
  "repos.actions.organization_secrets.list": listRepoOrgSecretsOperation,
  "orgs.actions.secrets.public_key": getOrgSecretPublicKeyOperation,
  "orgs.actions.secrets.list": listOrgSecretsOperation,
  "orgs.actions.secrets.get": getOrgSecretOperation,
  "orgs.actions.secrets.set": setOrgSecretOperation,
  "orgs.actions.secrets.delete": deleteOrgSecretOperation,
  "orgs.actions.secrets.repos.list": listOrgSecretReposOperation,
  "orgs.actions.secrets.repos.set": setOrgSecretReposOperation,
  "orgs.actions.secrets.repos.add": addOrgSecretRepoOperation,
  "orgs.actions.secrets.repos.remove": removeOrgSecretRepoOperation,
  "repos.actions.variables.list": listRepoVariablesOperation,
  "repos.actions.variables.create": createRepoVariableOperation,
  "repos.actions.variables.get": getRepoVariableOperation,
  "repos.actions.variables.update": updateRepoVariableOperation,
  "repos.actions.variables.delete": deleteRepoVariableOperation,
  "repos.actions.organization_variables.list": listRepoOrgVariablesOperation,
  "repos.environments.list": listEnvironmentsOperation,
  "repos.environments.get": getEnvironmentOperation,
  "repos.environments.put": putEnvironmentOperation,
  "repos.environments.delete": deleteEnvironmentOperation,
  "repos.environments.branch_policies.list": listBranchPoliciesOperation,
  "repos.environments.branch_policies.create": createBranchPolicyOperation,
  "repos.environments.branch_policies.get": getBranchPolicyOperation,
  "repos.environments.branch_policies.update": updateBranchPolicyOperation,
  "repos.environments.branch_policies.delete": deleteBranchPolicyOperation,
  "repos.environments.secrets.public_key": getEnvironmentSecretPublicKeyOperation,
  "repos.environments.secrets.list": listEnvironmentSecretsOperation,
  "repos.environments.secrets.get": getEnvironmentSecretOperation,
  "repos.environments.secrets.set": setEnvironmentSecretOperation,
  "repos.environments.secrets.delete": deleteEnvironmentSecretOperation,
  "repos.environments.variables.list": listEnvironmentVariablesOperation,
  "repos.environments.variables.create": createEnvironmentVariableOperation,
  "repos.environments.variables.get": getEnvironmentVariableOperation,
  "repos.environments.variables.update": updateEnvironmentVariableOperation,
  "repos.environments.variables.delete": deleteEnvironmentVariableOperation,
  "orgs.actions.variables.list": listOrgVariablesOperation,
  "orgs.actions.variables.create": createOrgVariableOperation,
  "orgs.actions.variables.get": getOrgVariableOperation,
  "orgs.actions.variables.update": updateOrgVariableOperation,
  "orgs.actions.variables.delete": deleteOrgVariableOperation,
  "repos.actions.retention.get": getRepoRetentionOperation,
  "repos.actions.retention.set": setRepoRetentionOperation,
  "repos.actions.retention.delete": deleteRepoRetentionOperation,
  "orgs.actions.retention.get": getOrgRetentionOperation,
  "orgs.actions.retention.set": setOrgRetentionOperation,
  "orgs.actions.retention.delete": deleteOrgRetentionOperation,
  "orgs.exports.create": startOrgExportOperation,
  "orgs.exports.get": getOrgExportOperation,
  "orgs.actions.variables.repos.list": listOrgVariableReposOperation,
  "orgs.actions.variables.repos.set": setOrgVariableReposOperation,
  "orgs.actions.variables.repos.add": addOrgVariableRepoOperation,
  "orgs.actions.variables.repos.remove": removeOrgVariableRepoOperation,
  "admin.ci.secrets.rewrap": rewrapCiSecretsOperation,
  "admin.ci.data_key.get": getCiDataKeyOperation,
  "admin.ci.data_key.replace": replaceCiDataKeyOperation,
  "pulls.merge": mergePullOperation,
  "pulls.conflicts.get": getPullConflictsOperation,
  "pulls.required_checks.get": getPullRequiredChecksOperation,
  "pulls.status.get": getPullStatusOperation,
  "pulls.conflicts.resolve": resolvePullConflictsOperation,
  "pulls.branch.update": updatePullBranchOperation,
  "stacks.get": getStackOperation,
  "stacks.summary": getStackSummaryOperation,
  "stacks.land": landStackOperation,
  "stacks.land.get": getStackLandOperation,
  "stacks.land.abort": abortStackLandOperation,
  "pulls.comments.list": listReviewCommentsOperation,
  "pulls.comments.create": createReviewCommentOperation,
  "pulls.comments.get": getReviewCommentOperation,
  "pulls.comments.update": updateReviewCommentOperation,
  "pulls.comments.delete": deleteReviewCommentOperation,
  "pulls.threads.list": listReviewThreadsOperation,
  "pulls.threads.resolve": resolveReviewThreadOperation,
  "pulls.threads.unresolve": unresolveReviewThreadOperation,
  "pulls.suggestions.apply": applySuggestionsOperation,
  "pulls.files.list": listPullFilesOperation,
  "pulls.commits.list": listPullCommitsOperation,
  "pulls.reviews.list": listReviewsOperation,
  "pulls.reviews.get": getReviewOperation,
  "pulls.reviews.create": createReviewOperation,
  "pulls.reviews.dismiss": dismissReviewOperation,
  "pulls.requested_reviewers.list": listRequestedReviewersOperation,
  "pulls.requested_reviewers.add": requestReviewersOperation,
  "pulls.requested_reviewers.add_teams": requestTeamReviewersOperation,
  "pulls.requested_reviewers.remove": removeRequestedReviewersOperation,
  "pulls.code_owners.get": getPullCodeOwnersOperation,
  // The listing, get, lock and comments serve pull requests too, each kind on its own
  // permission.
  "issues.list": listIssuesOperation,
  "issues.references.list": listIssueReferencesOperation,
  "reactions.issue.list": listIssueReactionsOperation,
  "reactions.issue.create": createIssueReactionOperation,
  "reactions.issue.delete": deleteIssueReactionOperation,
  "reactions.comment.list": listCommentReactionsOperation,
  "reactions.comment.create": createCommentReactionOperation,
  "reactions.comment.delete": deleteCommentReactionOperation,
  "reactions.review_comment.list": listReviewCommentReactionsOperation,
  "reactions.review_comment.create": createReviewCommentReactionOperation,
  "reactions.review_comment.delete": deleteReviewCommentReactionOperation,
  "labels.list": listLabelsOperation,
  "labels.get": getLabelOperation,
  "labels.create": createLabelOperation,
  "labels.update": updateLabelOperation,
  "labels.delete": deleteLabelOperation,
  "labels.copy_defaults": copyDefaultLabelsOperation,
  "issues.labels.list": listIssueLabelsOperation,
  "issues.labels.add": addIssueLabelsOperation,
  "issues.labels.set": setIssueLabelsOperation,
  "issues.labels.remove": removeIssueLabelOperation,
  "issues.labels.clear": clearIssueLabelsOperation,
  "issues.assignees.add": addAssigneesOperation,
  "issues.assignees.remove": removeAssigneesOperation,
  "orgs.default_labels.get": getDefaultLabelsOperation,
  "orgs.default_labels.set": setDefaultLabelsOperation,
  "milestones.list": listMilestonesOperation,
  "milestones.get": getMilestoneOperation,
  "milestones.create": createMilestoneOperation,
  "milestones.update": updateMilestoneOperation,
  "milestones.delete": deleteMilestoneOperation,
  "releases.list": listReleasesOperation,
  "releases.latest": getLatestReleaseOperation,
  "releases.get_by_tag": getReleaseByTagOperation,
  "releases.get": getReleaseOperation,
  "releases.create": createReleaseOperation,
  "releases.update": updateReleaseOperation,
  "releases.delete": deleteReleaseOperation,
  "releases.retained.get": getRetainedAssetsOperation,
  "releases.retained.purge": purgeRetainedAssetsOperation,
  "releases.assets.get": getReleaseAssetOperation,
  "releases.assets.delete": deleteReleaseAssetOperation,
  "releases.assets.uploads.create": createAssetUploadOperation,
  "releases.assets.uploads.complete": completeAssetUploadOperation,
  "releases.assets.uploads.abort": abortAssetUploadOperation,
  "issues.create": createIssueOperation,
  "issues.get": getIssueOperation,
  "issues.update": updateIssueOperation,
  "issues.delete": deleteIssueOperation,
  "issues.lock": lockIssueOperation,
  "issues.unlock": unlockIssueOperation,
  "issues.comments.list": listCommentsOperation,
  "issues.comments.create": createCommentOperation,
  "issues.comments.get": getCommentOperation,
  "issues.comments.update": updateCommentOperation,
  "issues.comments.delete": deleteCommentOperation,

  // Stars are the caller's own, of repositories it can read.
  "stars.put": starRepoOperation,
  "stars.delete": unstarRepoOperation,
  "stars.list": listStarredOperation,
  "watching.get": getRepoSubscriptionOperation,
  "watching.put": setRepoSubscriptionOperation,
  "watching.delete": deleteRepoSubscriptionOperation,
  "watching.list": listSubscriptionsOperation,
  "watching.thread_get": getThreadSubscriptionOperation,
  "watching.thread_put": setThreadSubscriptionOperation,
  "watching.thread_delete": deleteThreadSubscriptionOperation,
  "notifications.list": listNotificationsOperation,
  "notifications.repo_list": listRepoNotificationsOperation,
  "notifications.thread_get": getNotificationThreadOperation,
  "notifications.thread_read": markNotificationThreadReadOperation,
  "notifications.thread_done": markNotificationThreadDoneOperation,
  "notifications.mark": markNotificationsReadOperation,
  "notifications.live_ticket": issueLiveTicketOperation,
  "notifications.repo_mark": markRepoNotificationsReadOperation,
  "notifications.subscription_get": getNotificationThreadSubscriptionOperation,
  "notifications.subscription_put": setNotificationThreadSubscriptionOperation,
  "notifications.subscription_delete": deleteNotificationThreadSubscriptionOperation,

  "feed.list": getFeedOperation,
  "feed.sync": syncFeedOperation,
  "feed.ack": ackFeedItemOperation,
  "feed.digest": getFeedDigestOperation,
  "users.emails.list": listUserEmailsOperation,
  "users.emails.add": addUserEmailsOperation,
  "users.emails.delete": deleteUserEmailsOperation,
  "users.emails.confirm": confirmUserEmailOperation,
  "users.emails.confirmation": requestUserEmailConfirmationOperation,
  "users.notification_settings.get": getNotificationSettingsOperation,
  "users.notification_settings.put": setNotificationSettingsOperation,

  "users.passkeys.list": listUserPasskeysOperation,
  "users.passkeys.delete": deleteUserPasskeyOperation,

  "quotas.user.get": getUserQuotaOperation,
  "quotas.org.get": getOrgQuotaOperation,
  "admin.quotas.set": setQuotaOperation,
  "admin.costs.get": getCostReportOperation,
  "costs.org.get": getOrgCostsOperation,

  "admin.effects.repair": repairEffectsOperation,

  "admin.events.replay": replayFailedEventsOperation,

  "admin.read_model.pause": pauseReadModelOperation,
  "admin.read_model.resume": resumeReadModelOperation,
  "admin.read_model.handshake": handshakeReadModelOperation,
  "admin.read_model.recovery.begin": beginReadModelRecoveryOperation,
  "admin.read_model.recovery.get": getReadModelRecoveryOperation,
  "admin.read_model.recovery.step": stepReadModelRecoveryOperation,
  "admin.read_model.export": getReadModelExportOperation,
  "admin.read_model.export_page": getReadModelExportPageOperation,

  "admin.restore.generation.advance": advanceRestoreGenerationOperation,
  "admin.restore.network_gc.pause": pauseRestoreNetworkGcOperation,
  "admin.restore.network_gc.resume": resumeRestoreNetworkGcOperation,
  "admin.restore.network_gc.status": getRestoreNetworkGcOperation,
  "admin.restore.reconciliation": getRestoreReconciliationOperation,

  "admin.search.backfill": backfillSearchOperation,
  "admin.search.indexing": setSearchIndexingOperation,
  "admin.search.status": getSearchStatusOperation,
  "search.issues": searchIssuesOperation,
  "search.repositories": searchRepositoriesOperation,
  "admin.search.check_index": checkSearchIndexOperation,
  "admin.search.rebuild_index": rebuildSearchIndexOperation,

  "repos.branches.list": listBranchesOperation,
  "repos.branches.get": getBranchOperation,
  "repos.tags.list": listTagsOperation,
  "repos.commits.list": listCommitsOperation,
  "repos.blame.get": getBlameOperation,
  "repos.commits.get": getCommitOperation,
  "repos.commits.files.list": listCommitFilesOperation,
  "statuses.create": createStatusOperation,
  "statuses.list": listStatusesOperation,
  "statuses.combined": getCombinedStatusOperation,
  "checks.runs.list": listCheckRunsOperation,
  "actions.runs.list": listWorkflowRunsOperation,
  "actions.runs.get": getWorkflowRunOperation,
  "actions.runs.graph.get": getWorkflowRunGraphOperation,
  "actions.runs.jobs.list": listWorkflowRunJobsOperation,
  "actions.runs.jobs.get": getWorkflowRunJobOperation,
  "actions.runs.jobs.live_ticket": issueJobLogTicketOperation,
  "actions.runs.jobs.logs.read": readJobLogOperation,
  "actions.runs.artifacts.list": listWorkflowRunArtifactsOperation,
  "actions.runs.artifacts.get": getWorkflowRunArtifactOperation,
  "actions.runs.artifacts.delete": deleteWorkflowRunArtifactOperation,
  "actions.runs.cancel": cancelWorkflowRunOperation,
  "actions.runs.force_cancel": forceCancelWorkflowRunOperation,
  "actions.runs.rerun": rerunWorkflowRunOperation,
  "actions.runs.approve": approveWorkflowRunOperation,
  "actions.workflows.list": listWorkflowsOperation,
  "actions.workflows.runs.list": listRunsOfWorkflowOperation,
  "actions.workflows.dispatch": dispatchWorkflowOperation,
  "repos.compare": compareCommitsOperation,
  "repos.compare.files.list": listCompareFilesOperation,
  "repos.contents.get": getContentsOperation,
  "repos.contents.root": getRootContentsOperation,
  "repos.readme.get": getReadmeOperation,
  "repos.codeowners.errors": getCodeOwnersErrorsOperation,
  "repos.trees.get": getTreeOperation,
  "repos.paths.list": listPathsOperation,
  "repos.archives.get": getArchiveOperation,
  "repos.maintenance.get": getMaintenanceOperation,
  "repos.maintenance.clear_stop": clearMaintenanceStopOperation,

  "repos.contents.put": putContentsOperation,
  "repos.contents.delete": deleteContentsOperation,
  "repos.file_commits.create": createFileCommitOperation,
  "repos.refs.create": createRefOperation,
  "repos.refs.delete": deleteRefOperation,

  "uploads.create": createUploadSession,
  "uploads.get": getUploadSession,
  "uploads.complete": completeUploadSession,
  "uploads.abort": abortUploadSession,
  "imports.create": startImport,
  "imports.get": getRepoImport,
};
