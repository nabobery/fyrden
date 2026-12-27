import type { RefActor } from "@fyrden/adapters-cloudflare/git";
import type {
  createPull,
  getPull,
  getPullConflicts,
  getPullRequiredChecks,
  Input,
  listPullCommits,
  listPullFiles,
  listPulls,
  mergePull,
  Output,
  resolvePullConflicts,
  updatePull,
  updatePullBranch,
} from "@fyrden/api-contract";
import { MAX_PAGE_BYTES } from "@fyrden/api-contract";
import {
  MAX_PULL_TEAM_REVIEWERS,
  MAX_REQUESTED_REVIEWERS,
  MAX_TEAM_REVIEWERS,
} from "@fyrden/domain";
import { viewerOf } from "../anonymous/reader.js";
import { mayUseAuthorized, repoFor, repoForRole } from "../git/chunked/operations.js";
import { decodeBytesCursor, decodeCursor, encodeBytesCursor, encodeCursor } from "../ops/cursor.js";
import { hasPermission, type OpContext, OperationError } from "../ops/execute.js";
import { pageOf } from "../ops/pages.js";
import { resolveVerification } from "../signing/verification.js";
import { actorGrowth, withActors, withActorsAfterWrite } from "./actors.js";
import { changedFile } from "./browse.js";
import { authorize, findReposById, networkReposOf, type RepoEntry } from "./directory.js";
import { commitIdentityFor, commitIdentityOf } from "./file-writes.js";
import { visibleRepos } from "./output.js";
import { pullOutput } from "./shapes.js";
import { tokenKinds } from "./subjects.js";

/** The kinds the caller reads in `entry` (its token's limits; both take the same role). */
export const readable = (ctx: OpContext, entry: RepoEntry) => tokenKinds(ctx, entry, "read");

/**
 * Pull requests as the caller may see them: `head_repo_id` null for a
 * fork it may not see with its own role (as a repository's `parent_id`,
 * `visibleParents`); `head_is_fork` still says the head is in one.
 */
export async function withVisibleHeads<T extends { readonly head_repo_id: string | null }>(
  ctx: OpContext,
  pulls: readonly T[],
): Promise<T[]> {
  const heads = pulls.flatMap((p) => (p.head_repo_id === null ? [] : [p.head_repo_id]));
  const visible =
    heads.length === 0
      ? new Set<string>()
      : await visibleRepos(ctx.env, ctx.auth, heads, ctx.metrics);
  return pulls.map((p) =>
    p.head_repo_id === null || visible.has(p.head_repo_id) ? p : { ...p, head_repo_id: null },
  );
}

const withVisibleHead = async <T extends { readonly head_repo_id: string | null }>(
  ctx: OpContext,
  pull: T,
): Promise<T> => (await withVisibleHeads(ctx, [pull]))[0] ?? pull;

/**
 * Only for the answer to a change already committed (as
 * `withActorsAfterWrite`): a fork whose visibility can't be read is shown
 * as one the caller may not see.
 */
export async function withVisibleHeadAfterWrite<T extends { readonly head_repo_id: string | null }>(
  ctx: OpContext,
  pull: T,
): Promise<T> {
  try {
    return await withVisibleHead(ctx, pull);
  } catch (error) {
    ctx.log.warn("head repository visibility not read for a committed change", { error });
    return pull.head_repo_id === null ? pull : { ...pull, head_repo_id: null };
  }
}

/** The caller as the repository object records it. */
export function actorOf(ctx: OpContext): RefActor {
  return {
    principal: ctx.auth.principalId,
    tokenId: ctx.auth.id,
    grantId: ctx.auth.grantId,
    actChain: ctx.auth.act,
    requestId: ctx.requestId ?? null,
    via: "api",
  };
}

const repoNotFound = (entry: RepoEntry) =>
  new OperationError(
    404,
    "repo_not_found",
    `No repository ${entry.ownerHandle}/${entry.name} was found.`,
  );
const pullNotFound = (number: number) =>
  new OperationError(404, "pull_not_found", `The repository has no pull request ${number}.`);

/** The problem for a refusal the repository object answered with. */
/**
 * 409 `stale`: a change made from a version (or a label's id) that moved on,
 * with the version it is at now when the refusal knows it.
 */
/** Teams named as one account's, of a repository another owns now (transferred): 409 `stale`. */
export function teamOwnerChanged(): OperationError {
  return new OperationError(
    409,
    "stale",
    "The repository belongs to another account than team_owner now: its teams are not the ones named. Read it again.",
  );
}

export function staleError(currentVersion?: number): OperationError {
  return new OperationError(
    409,
    "stale",
    "It changed since the version given (expected_version or expected_id): read it again.",
    undefined,
    currentVersion,
  );
}

/** The version a refusal carries (`stale`'s), if any. */
export const refusedVersion = (result: object): number | undefined =>
  "version" in result && typeof result.version === "number" ? result.version : undefined;

export const repoExporting = () =>
  new OperationError(
    409,
    "repo_exporting",
    "The repository is being exported; try the change again in a moment.",
  );

export function failure(entry: RepoEntry, code: string, number?: number): OperationError {
  switch (code) {
    case "not_found":
      return pullNotFound(number ?? 0);
    case "base_not_found":
      return new OperationError(422, "base_not_found", "The base branch does not exist.");
    case "head_not_found":
      return new OperationError(422, "head_not_found", "The head branch does not exist.");
    case "same_branches":
      return new OperationError(
        422,
        "same_branches",
        "The head and base must be different branches.",
      );
    case "too_expensive":
      return new OperationError(
        422,
        "too_expensive",
        "The head's history is too far from the base's to import here.",
      );
    case "view_full":
      return new OperationError(
        422,
        "view_full",
        "The base repository borrows as many packs from its fork network as it can hold, and they are too large to merge.",
      );
    case "too_many_refs":
      return new OperationError(
        422,
        "too_many_refs",
        "The repository holds as many refs as it may; delete branches or tags to make room.",
      );
    case "no_commits":
      return new OperationError(
        422,
        "no_commits",
        "The head has no commits the base does not have.",
      );
    case "already_exists":
      return new OperationError(
        422,
        "pull_exists",
        `A pull request between these branches is already open${number ? `: #${number}` : ""}.`,
      );
    case "forbidden":
      return new OperationError(
        403,
        "forbidden",
        "Your role on the repository does not allow this on someone else's pull request.",
      );
    case "wrong_state":
      return new OperationError(
        422,
        "wrong_state",
        "The pull request's state does not allow this.",
      );
    case "head_ref_deleted":
      return new OperationError(
        422,
        "head_ref_deleted",
        "The head branch was deleted; restore it to reopen the pull request.",
      );
    case "repo_transferring":
      return new OperationError(
        409,
        "repo_transferring",
        "The repository is being transferred; its pull requests change once it lands.",
      );
    case "repo_exporting":
      return repoExporting();
    case "review_not_found":
      return new OperationError(404, "review_not_found", "The pull request has no such review.");
    case "own_pull_request":
      return new OperationError(
        422,
        "own_pull_request",
        "You cannot approve or request changes on your own pull request; comment instead.",
      );
    case "body_required":
      return new OperationError(
        422,
        "body_required",
        "Requesting changes or commenting needs a body.",
      );
    case "commit_not_in_pull":
      return new OperationError(
        422,
        "commit_not_in_pull",
        "commit_id is not a head this pull request has had; read it again for its head.sha.",
      );
    case "reviewer_no_access":
      return new OperationError(
        422,
        "reviewer_no_access",
        "A reviewer cannot read this repository.",
      );
    case "reviewer_is_author":
      return new OperationError(
        422,
        "reviewer_is_author",
        "A review cannot be requested of the pull request's author.",
      );
    case "too_many_reviewers":
      return new OperationError(
        422,
        "too_many_reviewers",
        `A pull request may have at most ${MAX_REQUESTED_REVIEWERS} reviews requested at once, a team counting as one.`,
      );
    case "team_not_found":
      return new OperationError(
        422,
        "team_not_found",
        "A team named is not one of the repository's organization's teams that can read it.",
      );
    case "team_too_large":
      return new OperationError(
        422,
        "team_too_large",
        `A team may be asked with at most ${MAX_TEAM_REVIEWERS} members, and a pull request's teams with ${MAX_PULL_TEAM_REVIEWERS} in all.`,
      );
    case "team_audience_unavailable":
      return new OperationError(
        409,
        "team_audience_unavailable",
        "The teams' members could not be read just now; try again.",
      );
    case "team_owner_changed":
      return teamOwnerChanged();
    case "locked":
      return new OperationError(
        403,
        "conversation_locked",
        "The conversation is locked: only write access and above may comment or review.",
      );
    case "busy":
      return new OperationError(409, "busy", "The repository is busy; try again.");
    case "stale":
      return staleError();
    default:
      return repoNotFound(entry);
  }
}

function pullStub(ctx: OpContext, entry: RepoEntry, method: string) {
  ctx.metrics.count("do.request", { class: "RepoDO", method });
  return ctx.env.REPO.getByName(entry.id);
}

export async function listPullsOperation(
  ctx: OpContext,
  input: Input<typeof listPulls>,
): Promise<Output<typeof listPulls>> {
  // The cursor is the last pull request's number.
  const { entry, read } = await repoForRole(
    ctx,
    input.owner,
    input.repo,
    "pull_requests:read",
    input.cursor === undefined
      ? { method: "listPulls", args: [input.state, undefined, input.per_page + 1] }
      : undefined,
  );
  const after = decodeCursor(input.cursor, (n) => /^[1-9][0-9]{0,15}$/.test(n));
  const pulls =
    read?.method === "listPulls"
      ? read.value
      : await pullStub(ctx, entry, "listPulls").listPulls(
          input.state,
          after === "" ? undefined : Number(after),
          input.per_page + 1,
        );
  if (!pulls) throw repoNotFound(entry);
  const page = pageOf(
    pulls,
    input.per_page,
    (p) => pullOutput(p, readable(ctx, entry)),
    MAX_PAGE_BYTES,
    actorGrowth,
  );
  return withActors<Output<typeof listPulls>>(ctx, {
    pull_requests: await withVisibleHeads(ctx, page.shown),
    next_cursor: page.more && page.last ? encodeCursor(String(page.last.number)) : null,
  });
}

export async function getPullOperation(
  ctx: OpContext,
  input: Input<typeof getPull>,
): Promise<Output<typeof getPull>> {
  const viewer = viewerOf(ctx.auth);
  const { entry, read } = await repoForRole(ctx, input.owner, input.repo, "pull_requests:read", {
    method: "getPull",
    args: [input.pull_number, viewer],
  });
  const pull =
    read?.method === "getPull"
      ? read.value
      : await pullStub(ctx, entry, "getPull").getPull(input.pull_number, viewer);
  if (pull === null) throw repoNotFound(entry);
  if (!pull) throw pullNotFound(input.pull_number);
  return withActors<Output<typeof getPull>>(
    ctx,
    await withVisibleHead(ctx, pullOutput(pull, readable(ctx, entry))),
  );
}

/** The `pulls.required_checks.get` operation (Fyrden's). */
export async function getPullRequiredChecksOperation(
  ctx: OpContext,
  input: Input<typeof getPullRequiredChecks>,
): Promise<Output<typeof getPullRequiredChecks>> {
  const authorized = await repoForRole(ctx, input.owner, input.repo, "pull_requests:read");
  const { entry } = authorized;
  // The answer is commit statuses: the token reads them too.
  if (!hasPermission("statuses:read", ctx.auth))
    throw new OperationError(
      403,
      "missing_permission",
      "pulls.required_checks.get needs the statuses:read permission too.",
    );
  if (!mayUseAuthorized(ctx, authorized, "statuses:read")) throw repoNotFound(entry);
  ctx.metrics.count("do.request", { class: "RepoDO", method: "requiredChecks" });
  const found = await ctx.env.REPO.getByName(entry.id).requiredChecks(input.pull_number);
  if (found === null) throw repoNotFound(entry);
  if (!found) throw pullNotFound(input.pull_number);
  return {
    head_sha: found.headSha,
    strict: found.strict,
    blocking: found.checks.some((c) => c.state !== "passed"),
    checks: found.checks.map((c) => ({
      context: c.check.context,
      integration_id: c.check.integration_id ?? null,
      state: c.state,
      rulesets: [...c.rulesets],
      deciding: c.deciding.map((d) => ({
        kind: d.kind,
        source: d.source,
        state: d.state,
        details_url: d.detailsUrl,
      })),
    })),
  };
}

export async function createPullOperation(
  ctx: OpContext,
  input: Input<typeof createPull>,
): Promise<Output<typeof createPull>> {
  const entry = await repoFor(ctx, input.owner, input.repo, "pull_requests:write");
  const fields = {
    title: input.title,
    body: input.body ? input.body : null,
    draft: input.draft,
    maintainerCanModify: input.maintainer_can_modify,
    baseRef: input.base,
  };
  const repo = ctx.env.REPO.getByName(entry.id);
  const head = await headRepoOf(ctx, entry, input.head, input.head_repo);
  let result:
    | Awaited<ReturnType<typeof repo.createPull>>
    | Awaited<ReturnType<typeof repo.createForkPull>>;
  if (head.repo === null) {
    ctx.metrics.count("do.request", { class: "RepoDO", method: "createPull" });
    result = await repo.createPull({ ...fields, headRef: head.branch }, actorOf(ctx));
  } else {
    ctx.metrics.count("do.request", { class: "RepoDO", method: "createForkPull" });
    result = await repo.createForkPull(
      { ...fields, headRef: head.branch, headRepoId: head.repo.id },
      actorOf(ctx),
    );
  }
  if (!result.ok) throw failure(entry, result.code, "number" in result ? result.number : undefined);
  return withActorsAfterWrite<Output<typeof createPull>>(
    ctx,
    await withVisibleHeadAfterWrite(ctx, pullOutput(result.record, readable(ctx, entry))),
  );
}

/**
 * The repository and branch `head` names: a branch of the base itself, or
 * GitHub's `owner:branch`, a branch of that owner's repository in the
 * base's fork network (`headRepo` names it when the owner has several the
 * caller reads), which the caller must be able to read. A repository the
 * caller cannot read is not there for it: it neither makes the name
 * ambiguous nor is told of.
 */
async function headRepoOf(
  ctx: OpContext,
  base: RepoEntry,
  head: string,
  headRepo: string | undefined,
): Promise<{ repo: RepoEntry | null; branch: string }> {
  const colon = head.indexOf(":");
  if (colon < 0) return { repo: null, branch: head };
  const owner = head.slice(0, colon);
  const branch = head.slice(colon + 1);
  if (branch === "")
    throw new OperationError(422, "invalid_input", "head names no branch after its owner.");
  const candidates = await networkReposOf(ctx.env, base.networkId, owner, headRepo, ctx.metrics);
  const notFound = new OperationError(
    422,
    "head_not_found",
    `${owner} has no repository in this repository's fork network to open a pull request from.`,
  );
  let found: RepoEntry | undefined;
  // One at a time, stopping at a second the caller reads: the calls are bounded by the candidates.
  for (const candidate of candidates) {
    const readable =
      candidate.id === base.id ||
      (await authorize(ctx.env, ctx.auth, candidate, "contents:read", ctx.metrics));
    if (!readable) continue;
    if (found)
      throw new OperationError(
        422,
        "head_repo_required",
        `${owner} has several repositories in this fork network; name one with head_repo.`,
      );
    found = candidate;
  }
  if (!found) throw notFound;
  return { repo: found.id === base.id ? null : found, branch };
}

export async function updatePullOperation(
  ctx: OpContext,
  input: Input<typeof updatePull>,
): Promise<Output<typeof updatePull>> {
  const entry = await repoFor(ctx, input.owner, input.repo, "pull_requests:write");
  const patch = {
    ...(input.title !== undefined && { title: input.title }),
    ...(input.body !== undefined && { body: input.body === "" ? null : input.body }),
    ...(input.state !== undefined && { state: input.state }),
    ...(input.base !== undefined && { base: input.base }),
    ...(input.draft !== undefined && { draft: input.draft }),
    ...(input.maintainer_can_modify !== undefined && {
      maintainerCanModify: input.maintainer_can_modify,
    }),
  };
  const stub = ctx.env.REPO.getByName(entry.id);
  // With a precondition, through a method an earlier object lacks (it fails, never skips it).
  ctx.metrics.count("do.request", {
    class: "RepoDO",
    method: input.expected_version === undefined ? "changePull" : "changePullAt",
  });
  const result =
    input.expected_version === undefined
      ? await stub.changePull(input.pull_number, patch, actorOf(ctx))
      : await stub.changePullAt(input.expected_version, input.pull_number, patch, actorOf(ctx));
  if (!result.ok && result.code === "stale") throw staleError(refusedVersion(result));
  if (!result.ok)
    throw failure(entry, result.code, "number" in result ? result.number : input.pull_number);
  return withActorsAfterWrite<Output<typeof updatePull>>(
    ctx,
    await withVisibleHeadAfterWrite(ctx, pullOutput(result.record, readable(ctx, entry))),
  );
}

export async function mergePullOperation(
  ctx: OpContext,
  input: Input<typeof mergePull>,
): Promise<Output<typeof mergePull>> {
  // git stops reading a message at a NUL (and fsck warns of one).
  for (const text of [input.commit_title, input.commit_message])
    if (text?.includes("\0"))
      throw new OperationError(422, "invalid_input", "A commit message must not contain NUL.");
  const entry = await repoFor(ctx, input.owner, input.repo, "contents:write");
  const repo = ctx.env.REPO.getByName(entry.id);
  ctx.metrics.count("do.request", { class: "RepoDO", method: "getPull" });
  const pull = await repo.getPull(input.pull_number);
  if (pull === null) throw repoNotFound(entry);
  if (!pull) throw pullNotFound(input.pull_number);
  const [mergerIdentity, pullAuthorIdentity, head] = await Promise.all([
    commitIdentityOf(ctx),
    commitIdentityFor(ctx, pull.authorId, pull.authorAct[0] ?? null),
    // A head branch in a fork: the default message names the fork's owner, as GitHub's does.
    pull.headRepoId ? findReposById(ctx.env, [pull.headRepoId], ctx.metrics) : [],
  ]);
  ctx.metrics.count("do.request", { class: "RepoDO", method: "mergePull" });
  const result = await repo.mergePull(
    {
      number: input.pull_number,
      method: input.merge_method,
      ...(input.sha !== undefined && { expectedHead: input.sha }),
      ...(input.commit_title !== undefined && { commitTitle: input.commit_title }),
      ...(input.commit_message !== undefined && { commitMessage: input.commit_message }),
      ownerHandle: head[0]?.ownerHandle ?? entry.ownerHandle,
      mergerIdentity,
      pullAuthorIdentity,
    },
    actorOf(ctx),
  );
  if (!result.ok) throw new OperationError(result.status, result.code, result.error);
  return { sha: result.value.sha, merged: true, message: "Pull Request successfully merged" };
}

/** A listing's cursor: the listing (an id the repository made) and where the next page starts. */
function decodeListingCursor(
  cursor: string | undefined,
): { listing: string; start: number } | null {
  if (cursor === undefined) return null;
  const bytes = decodeBytesCursor(cursor);
  const [listing = "", start = ""] = bytes ? new TextDecoder().decode(bytes).split(" ") : [];
  if (!/^[0-9a-f]{32}$/.test(listing) || !/^[1-9][0-9]{0,5}$/.test(start))
    throw new OperationError(422, "invalid_cursor", "The cursor is not one this API returned.");
  return { listing, start: Number(start) };
}

const encodeListingCursor = (listing: string | null, next: number | null) =>
  listing === null || next === null
    ? null
    : encodeBytesCursor(new TextEncoder().encode(`${listing} ${next}`));

export async function listPullFilesOperation(
  ctx: OpContext,
  input: Input<typeof listPullFiles>,
): Promise<Output<typeof listPullFiles>> {
  const entry = await repoFor(ctx, input.owner, input.repo, "pull_requests:read");
  const from = decodeListingCursor(input.cursor);
  ctx.metrics.count("do.request", { class: "RepoDO", method: "listPullFiles" });
  const result = await ctx.env.REPO.getByName(entry.id).listPullFiles(
    input.pull_number,
    from,
    input.per_page,
  );
  if (!result.ok) throw new OperationError(result.status, result.code, result.error);
  const page = result.value;
  return {
    files: page.files.map(changedFile),
    merge_base_sha: page.mergeBase,
    head_sha: page.head,
    truncated: page.truncated,
    next_cursor: encodeListingCursor(page.listing, page.next),
  };
}

export async function listPullCommitsOperation(
  ctx: OpContext,
  input: Input<typeof listPullCommits>,
): Promise<Output<typeof listPullCommits>> {
  const entry = await repoFor(ctx, input.owner, input.repo, "pull_requests:read");
  const from = decodeListingCursor(input.cursor);
  ctx.metrics.count("do.request", { class: "RepoDO", method: "listPullCommits" });
  const result = await ctx.env.REPO.getByName(entry.id).listPullCommits(
    input.pull_number,
    from,
    input.per_page,
  );
  if (!result.ok) throw new OperationError(result.status, result.code, result.error);
  return {
    commits: await resolveVerification(ctx, result.value.commits),
    next_cursor: encodeListingCursor(result.value.listing, result.value.next),
  };
}

export async function getPullConflictsOperation(
  ctx: OpContext,
  input: Input<typeof getPullConflicts>,
): Promise<Output<typeof getPullConflicts>> {
  const entry = await repoFor(ctx, input.owner, input.repo, "contents:read");
  ctx.metrics.count("do.request", { class: "RepoDO", method: "pullConflicts" });
  const result = await ctx.env.REPO.getByName(entry.id).pullConflicts(input.pull_number);
  if (!result.ok) throw new OperationError(result.status, result.code, result.error);
  const view = result.value;
  return {
    base_sha: view.baseSha,
    head_sha: view.headSha,
    conflict_snapshot: view.snapshot,
    files: view.files.map((f) => ({
      path: f.path,
      kind: f.kind,
      editable: f.editable,
      content: f.content,
      conflicts: f.conflicts,
    })),
  };
}

export async function resolvePullConflictsOperation(
  ctx: OpContext,
  input: Input<typeof resolvePullConflicts>,
): Promise<Output<typeof resolvePullConflicts>> {
  // git stops reading a message at a NUL (and fsck warns of one).
  if (input.commit_message?.includes("\0"))
    throw new OperationError(422, "invalid_input", "A commit message must not contain NUL.");
  const entry = await repoFor(ctx, input.owner, input.repo, "contents:write");
  ctx.metrics.count("do.request", { class: "RepoDO", method: "resolvePullConflicts" });
  const result = await ctx.env.REPO.getByName(entry.id).resolvePullConflicts(
    {
      number: input.pull_number,
      identity: await commitIdentityOf(ctx),
      snapshot: input.conflict_snapshot,
      files: input.files,
      ...(input.commit_message !== undefined && { message: input.commit_message }),
    },
    actorOf(ctx),
  );
  if (!result.ok) throw new OperationError(result.status, result.code, result.error);
  return { sha: result.value.sha, markers: [...result.value.markers] };
}

export async function updatePullBranchOperation(
  ctx: OpContext,
  input: Input<typeof updatePullBranch>,
): Promise<Output<typeof updatePullBranch>> {
  const entry = await repoFor(ctx, input.owner, input.repo, "contents:write");
  ctx.metrics.count("do.request", { class: "RepoDO", method: "updatePullBranch" });
  const result = await ctx.env.REPO.getByName(entry.id).updatePullBranch(
    {
      number: input.pull_number,
      identity: await commitIdentityOf(ctx),
      ...(input.expected_head_sha !== undefined && { expectedHead: input.expected_head_sha }),
    },
    actorOf(ctx),
  );
  if (!result.ok) throw new OperationError(result.status, result.code, result.error);
  return {
    message: "Updating pull request branch.",
    url: `${ctx.requestOrigin}/api/repos/${entry.ownerHandle}/${entry.name}/pulls/${input.pull_number}`,
    sha: result.value.sha,
  };
}
