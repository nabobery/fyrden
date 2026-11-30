import { isValidHandle } from "../principals/principal.js";
import { REPO_NAME_PATTERN } from "../repos/name.js";
import { remoteAction } from "./action-reference.js";
import { type ActionsAccessLevel, actionsAccessFits } from "./actions-access.js";
import type { Workflow } from "./workflow-schema.js";

/** A short-form `owner/repo` a job uses, case-folded, with every ref it names in order of use. */
export interface ActionPair {
  readonly owner: string;
  readonly name: string;
  readonly refs: readonly string[];
  /**
   * False when the pair may not be newly bound: no forge repository could sit at it, or the job's
   * reservation did not price fetching it (`pricedPairs`). Unbound, it resolves on github.com.
   */
  readonly bindable: boolean;
}

/** Folds ASCII letters only, as the directory's NOCASE collation does: no other character matches another. */
export const asciiFold = (text: string): string =>
  text.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));

/** Every distinct short-form pair the steps of job `jobId` use; local and docker actions are not pairs. */
export function actionPairs(workflow: Workflow, jobId: string): ActionPair[] {
  const job = workflow.jobs.find((j) => j.id.value === jobId);
  const found = new Map<string, { owner: string; name: string; refs: string[] }>();
  for (const step of job?.steps ?? []) {
    if (step.kind !== "uses") continue;
    const action = remoteAction(step.uses.value);
    if (!action) continue;
    const owner = asciiFold(action.owner);
    const name = asciiFold(action.repo);
    const key = `${owner}/${name}`;
    const entry = found.get(key) ?? { owner, name, refs: [] };
    if (!entry.refs.includes(action.ref)) entry.refs.push(action.ref);
    found.set(key, entry);
  }
  return [...found.values()].map((p) => ({
    ...p,
    bindable: isValidHandle(p.owner) && REPO_NAME_PATTERN.test(p.name),
  }));
}

/** `priced` holds `owner/name@ref` entries: a pair is priced when every ref it names is. */
export const pairPriced = (pair: ActionPair, priced: ReadonlySet<string>): boolean =>
  pair.refs.every((ref) => priced.has(`${pair.owner}/${pair.name}@${ref}`));

/**
 * `pairs` as a job may bind them: one its reservation did not price never becomes a new binding,
 * since fetching it from this forge would go uncharged. A binding made earlier still decides it.
 */
export function pricedPairs(
  pairs: readonly ActionPair[],
  priced: ReadonlySet<string>,
): ActionPair[] {
  return pairs.map((p) => (p.bindable && !pairPriced(p, priced) ? { ...p, bindable: false } : p));
}

export interface ResolutionRun {
  /** The account of the runner claiming the job. */
  readonly accountId: string;
  readonly accountHandle: string;
  /** The run repository's owner when the run was made. */
  readonly runOwnerId: string;
  readonly runRepoId: string;
  readonly fork: boolean;
  /** `FYRDEN_CI_FORGE_ACTIONS`: whether new bindings are made. */
  readonly forgeActions: boolean;
}

export interface ResolutionContext extends ResolutionRun {
  /** `FYRDEN_CI_FORGE_ACTIONS_DELIVERY` off: no pair resolves locally. */
  readonly deliveryStopped: boolean;
  /** The runner is limited to the run's repository alone. */
  readonly runnerDedicated: boolean;
  /** The runner's address on this forge is not known: no pair can be fetched from it. */
  readonly originUnknown?: boolean;
}

export interface BoundRepository {
  readonly state: "active" | "deleting" | "deleted";
  readonly ownerId: string;
  readonly ownerHandle: string;
  readonly ownerType: "user" | "org";
  readonly name: string;
  readonly actionsAccess: ActionsAccessLevel;
  readonly transferring: boolean;
  readonly lastTransfer: string | null;
}

/** A consumer's binding of a pair; `repository` is absent when the bound id is no longer in the directory. */
export type ActionBinding =
  | {
      readonly kind: "none";
      /** A repository of the account at the pair is being deleted or moved, so nothing binds it now. */
      readonly repositoryChanging?: boolean;
    }
  | { readonly kind: "github" }
  | { readonly kind: "repo"; readonly repoId: string; readonly repository?: BoundRepository };

export type UnavailableReason =
  /** The bound repository was renamed, moved, deleted or unshared. */
  | "binding_changed"
  /** A pair that should have been bound was not: the consumer's binding limit was reached, or it changed hands. */
  | "not_bound"
  /** A pair that should have been bound was not: a repository at it is being moved or deleted. */
  | "repository_changing"
  | "fork_run"
  /** The run's repository moved to another account after the run was made. */
  | "owner_changed"
  | "paused"
  /** The payload with the pair rewritten to this forge is over the runner's cap. */
  | "payload"
  /** The reservation did not price the pair's fetches from this forge. */
  | "not_priced"
  /** The runner's address on this forge is not known, so no forge URL can be written. */
  | "no_origin";

export type ActionOutcome =
  | { readonly kind: "github" }
  | {
      readonly kind: "local";
      readonly repoId: string;
      readonly ownerId: string;
      readonly lastTransfer: string | null;
      readonly owner: string;
      readonly name: string;
    }
  /** Only a runner limited to the run's repository alone may take the job. */
  | { readonly kind: "wait" }
  | { readonly kind: "unavailable"; readonly reason: UnavailableReason };

const trustedRun = (ctx: ResolutionRun) => !ctx.fork && ctx.runOwnerId === ctx.accountId;

/**
 * Whether an unbound pair is bound on first use: only under the run account's own
 * handle, by a trusted run, with new bindings on. Every other unbound pair goes to
 * github.com without a binding.
 */
export function isBindingCandidate(pair: ActionPair, ctx: ResolutionRun): boolean {
  return (
    ctx.forgeActions &&
    trustedRun(ctx) &&
    pair.bindable &&
    asciiFold(pair.owner) === asciiFold(ctx.accountHandle)
  );
}

export function bindingCandidates(pairs: readonly ActionPair[], ctx: ResolutionRun): ActionPair[] {
  return pairs.filter((p) => isBindingCandidate(p, ctx));
}

const sharedWithAccount = (repo: BoundRepository) =>
  repo.actionsAccess !== "none" && actionsAccessFits(repo.actionsAccess, repo.ownerType);

/**
 * How `pair` resolves from the consumer's binding as read after its bindings were
 * written. A repository binding resolves only to that repository, and only while
 * it is live in the run's account at the pair as written and readable by the
 * run's repository; otherwise it fails closed, never falling back to github.com.
 */
export function decideAction(
  pair: ActionPair,
  binding: ActionBinding,
  ctx: ResolutionContext,
): ActionOutcome {
  if (binding.kind === "none") {
    if (!isBindingCandidate(pair, ctx)) return { kind: "github" };
    return {
      kind: "unavailable",
      reason: binding.repositoryChanging ? "repository_changing" : "not_bound",
    };
  }
  if (binding.kind === "github") return { kind: "github" };
  if (ctx.fork) return { kind: "unavailable", reason: "fork_run" };
  if (ctx.runOwnerId !== ctx.accountId) return { kind: "unavailable", reason: "owner_changed" };
  const repo = binding.repository;
  const ownRepository = binding.repoId === ctx.runRepoId;
  const readable =
    repo !== undefined &&
    repo.state === "active" &&
    !repo.transferring &&
    repo.ownerId === ctx.accountId &&
    asciiFold(repo.ownerHandle) === asciiFold(pair.owner) &&
    asciiFold(repo.name) === asciiFold(pair.name) &&
    (ownRepository || sharedWithAccount(repo));
  if (!readable) return { kind: "unavailable", reason: "binding_changed" };
  if (ctx.deliveryStopped) return { kind: "unavailable", reason: "paused" };
  if (ctx.originUnknown) return { kind: "unavailable", reason: "no_origin" };
  if (!sharedWithAccount(repo) && !ctx.runnerDedicated) return { kind: "wait" };
  return {
    kind: "local",
    repoId: binding.repoId,
    ownerId: repo.ownerId,
    lastTransfer: repo.lastTransfer,
    owner: repo.ownerHandle,
    name: repo.name,
  };
}
