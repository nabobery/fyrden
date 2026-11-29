import { remoteAction } from "./action-reference.js";
import { type ActionOutcome, asciiFold, type UnavailableReason } from "./action-resolution.js";
import type { UsesRewrite } from "./payload.js";

/** A pair resolved to a repository on this forge, as the task's offer resolved it. */
export interface LocalAction {
  readonly repoId: string;
  readonly ownerId: string;
  readonly lastTransfer: string | null;
  /** The repository's owner handle and name when resolved: what the rewritten `uses` names. */
  readonly owner: string;
  readonly name: string;
}

export type StoredAction = "github" | LocalAction | { readonly unavailable: UnavailableReason };

/**
 * Where a task's short-form actions resolve, fixed by the offer that assigned it: each
 * pair (`owner/name`, ASCII lower case) and the runner's origin on this forge.
 */
export interface TaskActions {
  readonly origin: string;
  readonly steps: Readonly<Record<string, StoredAction>>;
}

/** A task assigned before actions were resolved: every short form goes to github.com. */
export const LEGACY_TASK_ACTIONS: TaskActions = { origin: "", steps: {} };

/** What a job token may read of each forge action repository, keyed by the path it is fetched at. */
export type ActionGrant = Readonly<
  Record<
    string,
    { readonly repoId: string; readonly ownerId: string; readonly lastTransfer: string | null }
  >
>;

export const isLocal = (action: StoredAction | undefined): action is LocalAction =>
  typeof action === "object" && "repoId" in action;

/** The stored form of an outcome; a `wait` is never stored (the offer is refused before). */
export function storedAction(outcome: Exclude<ActionOutcome, { kind: "wait" }>): StoredAction {
  switch (outcome.kind) {
    case "github":
      return "github";
    case "unavailable":
      return { unavailable: outcome.reason };
    case "local": {
      const { repoId, ownerId, lastTransfer, owner, name } = outcome;
      return { repoId, ownerId, lastTransfer, owner, name };
    }
  }
}

export function withoutLocal(actions: TaskActions, reason: UnavailableReason): TaskActions {
  return {
    origin: actions.origin,
    steps: Object.fromEntries(
      Object.entries(actions.steps).map(([pair, action]) => [
        pair,
        isLocal(action) ? { unavailable: reason } : action,
      ]),
    ),
  };
}

/** `uses` as the runner fetches it: a forge pair as `<origin>/<owner>/<name>[/<path>]@<ref>`. */
export function forgeUsesRewrite(actions: TaskActions): UsesRewrite {
  return (uses) => {
    const action = remoteAction(uses);
    if (!action) return uses;
    const stored = actions.steps[`${asciiFold(action.owner)}/${asciiFold(action.repo)}`];
    return isLocal(stored)
      ? `${actions.origin}/${stored.owner}/${stored.name}${action.path}@${action.ref}`
      : uses;
  };
}

/** The first pair that cannot be delivered, and why. */
export function unavailableAction(
  actions: TaskActions,
): { readonly pair: string; readonly reason: UnavailableReason } | undefined {
  for (const [pair, action] of Object.entries(actions.steps))
    if (typeof action === "object" && "unavailable" in action)
      return { pair, reason: action.unavailable };
  return undefined;
}

export function actionGrant(actions: TaskActions): ActionGrant {
  const grant: Record<string, ActionGrant[string]> = {};
  for (const action of Object.values(actions.steps))
    if (isLocal(action))
      grant[`${asciiFold(action.owner)}/${asciiFold(action.name)}`] = {
        repoId: action.repoId,
        ownerId: action.ownerId,
        lastTransfer: action.lastTransfer,
      };
  return grant;
}

const UNAVAILABLE_MESSAGE: Readonly<Record<UnavailableReason, string>> = {
  binding_changed:
    "was bound to a repository on this forge that has since been renamed, moved, deleted or unshared; update the workflow, or have a repository admin clear the binding",
  not_bound:
    "could not be bound: the repository's limit of action bindings is reached, or it changed hands while the job was offered; have a repository admin clear unused bindings",
  repository_changing:
    "names a repository on this forge that is being moved or deleted, so it cannot be bound now; run the job again later",
  fork_run: "is bound to a repository on this forge, which a fork's run may not use",
  owner_changed:
    "is bound to a repository on this forge, and this run's repository moved to another account after the run was created",
  paused: "is bound to a repository on this forge, and forge actions are paused on this deployment",
  payload: "makes the job's payload too large once written as a URL on this forge",
  not_priced:
    "resolves to a repository on this forge, but the job's reservation did not include fetching it; run the job again",
  no_origin:
    "is bound to a repository on this forge, and the runner's address on this forge is not known",
};

export function unavailableActionError(pair: string, reason: UnavailableReason): string {
  return `action_unavailable: \`${pair}\` ${UNAVAILABLE_MESSAGE[reason]}`;
}

/** The stored resolution, read back; `null` (a task assigned before) is every pair on github.com. */
export function parseTaskActions(json: string | null): TaskActions {
  if (json === null) return LEGACY_TASK_ACTIONS;
  return JSON.parse(json) as TaskActions;
}
