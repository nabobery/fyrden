import {
  isAncestor,
  type Oid,
  oidFromBytes,
  oidFromHex,
  oidToHex,
  WalkLimitError,
} from "@fyrden/git-core";
import type { PushLogMeta } from "../../git/push/repo-push.js";
import { type Browsed, type BrowseFailure, fail } from "./browse.js";
import {
  type FileWriteDeps,
  type FileWriteInput,
  finishUpload,
  packOf,
  storeUpload,
  type WriterOf,
} from "./file-writes.js";
import { MERGE_POLICY } from "./merge.js";
import {
  keepObjects,
  keptObjects,
  type RebasePolicy,
  type ReplayCursor,
  type Replayed,
  rebaseCommits,
  replayCommits,
} from "./rebase-replay.js";

/*
 * A pull request's head branch rebased onto another tip: its own commits
 * (those none of the boundaries reaches) replayed one after the other, as
 * a rebase merge replays them (`rebase-replay.ts`), their new objects kept
 * in `merge_saga_objects` under the rebase's id, then published as one
 * push that moves the head branch from the head it was planned at only.
 * The caller owns the cursor (`HeadRebase`) and stores it with each commit
 * kept, in `stage`'s transaction.
 */

export interface HeadRebase {
  readonly rebaseId: string;
  readonly number: number;
  /** The head branch, without `refs/heads/`. */
  readonly headRef: string;
  /** The head the branch moves from. */
  readonly head: string;
  /** The tip the commits are replayed onto: a rebase is published only while its branch is there. */
  readonly onto: string;
  /** The commits replayed, oldest first. */
  readonly commits: readonly string[];
  readonly next: number;
  readonly tip: string;
  readonly tipTree: string;
  readonly bytes: number;
  readonly objects: number;
  readonly committer: { readonly name: string; readonly email: string };
  /** Seconds: every replayed commit's committer time, so a commit made again has the same bytes. */
  readonly committedAt: number;
}

export type HeadRebasePlan =
  | { readonly kind: "rebase"; readonly rebase: HeadRebase }
  /** The head already contains the tip it would go onto. */
  | { readonly kind: "up_to_date" }
  | { readonly kind: "refused"; readonly failure: BrowseFailure };

const EMPTY = fail(
  422,
  "nothing_to_rebase",
  "The head branch has no commits of its own above the layer below it.",
);

/** What a rebase of `head` onto `onto` replays: the commits none of `onto` and `boundaries` reach. */
export async function planHeadRebase(
  git: FileWriteDeps["git"],
  input: {
    readonly rebaseId: string;
    readonly number: number;
    readonly headRef: string;
    readonly head: Oid;
    readonly onto: Oid;
    readonly boundaries: readonly Oid[];
    readonly committer: { readonly name: string; readonly email: string };
    readonly committedAt: number;
  },
  policy: RebasePolicy,
): Promise<HeadRebasePlan> {
  const walk = { maxCommits: MERGE_POLICY.maxCommits };
  try {
    if (await isAncestor(git.commitGraph, "verified", input.onto, input.head, walk))
      return { kind: "up_to_date" };
  } catch (error) {
    if (!(error instanceof WalkLimitError)) throw error;
    return {
      kind: "refused",
      failure: fail(
        422,
        "too_expensive",
        "The head and the trunk are too far apart to rebase here.",
      ),
    };
  }
  const commits = await rebaseCommits(
    git.commitGraph,
    [input.onto, ...input.boundaries],
    input.head,
    { maxCommits: policy.maxCommits, maxWalk: MERGE_POLICY.maxCommits },
  );
  if (!commits.ok) return { kind: "refused", failure: commits };
  if (commits.value.length === 0) return { kind: "refused", failure: EMPTY };
  const [onto] = git.commitGraph.readSync([input.onto], "verified");
  if (!onto)
    return { kind: "refused", failure: fail(422, "unreadable", "The trunk's tip cannot be read.") };
  return {
    kind: "rebase",
    rebase: {
      rebaseId: input.rebaseId,
      number: input.number,
      headRef: input.headRef,
      head: oidToHex(input.head),
      onto: oidToHex(input.onto),
      commits: commits.value.map(oidToHex),
      next: 0,
      tip: oidToHex(input.onto),
      tipTree: oidToHex(onto.tree),
      bytes: 0,
      objects: 0,
      committer: input.committer,
      committedAt: input.committedAt,
    },
  };
}

export const replayed = (rebase: HeadRebase) => rebase.next >= rebase.commits.length;

/**
 * Replays the rebase's commits from `next` within one slice's bounds;
 * `stage` keeps each in the caller's transaction (with `keepRebased`) and
 * answers the cursor it stored, or null when the rebase is no longer the
 * caller's (the slice then ends).
 */
export async function replayHeadRebase(
  git: FileWriteDeps["git"],
  writeDeps: FileWriteDeps,
  rebase: HeadRebase,
  input: {
    readonly policy: () => RebasePolicy;
    readonly internalCalls: () => number;
    readonly stage: (made: Replayed, at: ReplayCursor) => boolean;
  },
): Promise<
  { readonly kind: "later" } | { readonly kind: "refused"; readonly failure: BrowseFailure }
> {
  const commits = new Uint8Array(rebase.commits.length * 20);
  rebase.commits.forEach((hex, i) => {
    commits.set(oidFromHex(hex), i * 20);
  });
  const at: ReplayCursor = {
    next: rebase.next,
    tip: oidFromHex(rebase.tip),
    tipTree: oidFromHex(rebase.tipTree),
    bytes: rebase.bytes,
    objects: rebase.objects,
  };
  const end = await replayCommits(git, {
    sagaId: rebase.rebaseId,
    commits,
    at,
    committer: rebase.committer,
    committedAt: rebase.committedAt,
    writeDeps,
    mode: "alarm",
    policy: input.policy,
    internalCalls: input.internalCalls,
    stage: (made) => input.stage(made, at),
  });
  return end.kind === "refused" ? end : { kind: "later" };
}

/**
 * In the caller's transaction: keeps one replayed commit's objects and
 * answers the rebase moved past it.
 */
export function keepRebased(
  git: FileWriteDeps["git"],
  rebase: HeadRebase,
  made: Replayed,
  at: ReplayCursor,
  policy: RebasePolicy,
): HeadRebase {
  const objects = keptObjects(made, policy);
  const kept = keepObjects(git, { sagaId: rebase.rebaseId, at, made, objects }, policy);
  return {
    ...rebase,
    next: rebase.next + 1,
    tip: oidToHex(kept.tip),
    tipTree: oidToHex(kept.tree),
    bytes: rebase.bytes + kept.bytes,
    objects: rebase.objects + kept.count,
  };
}

export function dropRebaseObjects(git: FileWriteDeps["git"], rebaseId: string): void {
  git.context.storage.sql.exec("DELETE FROM merge_saga_objects WHERE saga_id = ?", rebaseId);
}

/**
 * Publishes a replayed rebase: its kept objects as one pack, pushed to
 * move the head branch from `rebase.head` to its tip with every check a
 * push gets (the writer's token, the head branch's rulesets), `meta`'s
 * fence and writes in the commit's transaction. `short` when the memory
 * for the pack is not free now.
 */
export async function publishHeadRebase(
  writeDeps: FileWriteDeps,
  writer: WriterOf<FileWriteInput>,
  rebase: HeadRebase,
  meta: Pick<PushLogMeta, "fence" | "inCommit">,
): Promise<Browsed<true> | "short"> {
  const { git } = writeDeps;
  const memory = git.memory.tryReserve(3 * rebase.bytes + 1024 * 1024);
  if (!memory) return "short";
  let stored: Awaited<ReturnType<typeof storeUpload>>;
  try {
    const objects = git.context.storage.sql
      .exec<{ oid: ArrayBuffer; type: "blob" | "tree" | "commit"; data: ArrayBuffer }>(
        "SELECT oid, type, data FROM merge_saga_objects WHERE saga_id = ? ORDER BY rowid",
        rebase.rebaseId,
      )
      .toArray()
      .map((o) => ({
        type: o.type,
        oid: oidFromBytes(new Uint8Array(o.oid)),
        data: new Uint8Array(o.data),
      }));
    const pack = await packOf(git, objects);
    stored = await storeUpload(writeDeps, writer, {
      ref: `refs/heads/${rebase.headRef}`,
      head: oidFromHex(rebase.head),
      commit: oidFromHex(rebase.tip),
      pack,
    });
  } finally {
    memory.release();
  }
  if (!stored.ok) return stored;
  return finishUpload(writeDeps, writer, stored.value, { ...meta, via: "api" });
}
