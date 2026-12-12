import { packObjectKey, type RepoGitStorage } from "@fyrden/adapters-cloudflare/git";
import { heldPacksPage } from "./member.js";
import type { MemberClaim, MemberClaimsAnswer } from "./pause.js";
import { type ReclaimProgress, reclaimProgress } from "./reclaim.js";
import type { MemberState } from "./registry.js";

/** Packs one page checks at most: a network call per network on the page and two R2 heads a pack. */
export const RECONCILIATION_PAGE_MAX = 100;

/** Packs whose bytes are looked up at once. Proposed. */
const HEADS_AT_ONCE = 10;

export type ReconciliationProblem =
  /** The pack's bytes, or its index, are not in the bucket. */
  | "pack_missing"
  | "idx_missing"
  /** The network deleted the pack's bytes. */
  | "network_deleted"
  /** The network is to delete it (not yet past its deletion fence; a claim still saves it). */
  | "deletion_pending"
  /** The network is deleting it, past its fence: nothing saves it. */
  | "deletion_fenced"
  /** The network knows the pack, and this repository does not claim it. */
  | "not_claimed"
  /** The network knows the pack, and does not count this repository among its members. */
  | "not_member"
  /** A pack the repository borrows, which its network does not know. */
  | "borrowed_unknown"
  /** The network could not be asked. */
  | "network_unavailable";

export interface ReconciledPack {
  readonly packId: string;
  readonly networkId: string;
  readonly origin: string;
  readonly state: string;
  readonly ok: boolean;
  readonly problems: readonly ReconciliationProblem[];
}

export interface ReconciledNetwork {
  readonly networkId: string;
  readonly available: boolean;
  /** The network records its id (it was forked). */
  readonly recorded: boolean;
  readonly member: MemberState | null;
  readonly paused: boolean;
}

export type UnverifiedReason =
  /** The repository's generation is not the one the operator expects: an earlier restore's reclaim proves nothing. */
  | "epoch_mismatch"
  /** A restored repository that was deleted is reopened into its deletion, never reconciled. */
  | "repository_deleted"
  | "reclaim_unfinished"
  | "pack_problems";

export interface Reconciliation {
  /** The repository's generation, or zero when no identity is available during erase. */
  readonly epochGen: number;
  readonly reclaim: ReclaimProgress | null;
  readonly networks: readonly ReconciledNetwork[];
  readonly packs: readonly ReconciledPack[];
  /** Where the next page starts; null after the last. */
  readonly next: string | null;
  /**
   * The object runs at the expected generation and is not being deleted,
   * the reclaim job queued for that generation is done, and every pack of
   * this page is ok.
   */
  readonly verified: boolean;
  readonly unverified: readonly UnverifiedReason[];
}

export interface RestoreCheckDeps {
  readonly git: RepoGitStorage;
  readonly bucket: R2Bucket;
  readonly network: (networkId: string) => {
    memberClaims(input: {
      networkId: string;
      repoId: string;
      packIds: readonly string[];
    }): Promise<MemberClaimsAnswer>;
  };
  readonly repoId: string;
  readonly epochGen: number;
  /** Whether the repository is frozen for deletion after the network and bucket calls. */
  readonly deleted: () => boolean;
}

export async function restoreReconciliation(
  deps: RestoreCheckDeps,
  input: {
    readonly expectedEpoch: number;
    /** The directory marks the repository deleted or being deleted (before its object is frozen). */
    readonly directoryDeleted?: boolean;
    readonly after?: string;
    readonly limit: number;
  },
): Promise<Reconciliation> {
  const { git, bucket, repoId } = deps;
  const { metrics } = git.context;
  const limit = Math.max(1, Math.min(RECONCILIATION_PAGE_MAX, Math.floor(input.limit)));
  const reclaim = reclaimProgress(git) ?? null;
  const rows = heldPacksPage(git, input.after ?? "", limit + 1);
  const page = rows.slice(0, limit);
  const byNetwork = new Map<string, string[]>();
  for (const row of page)
    byNetwork.set(row.network_id, [...(byNetwork.get(row.network_id) ?? []), row.pack_id]);

  const networks: ReconciledNetwork[] = [];
  const claims = new Map<string, MemberClaim>();
  for (const [networkId, packIds] of byNetwork) {
    metrics.count("do.request", { class: "NetworkDO", method: "memberClaims" });
    let answer: MemberClaimsAnswer;
    try {
      answer = await deps.network(networkId).memberClaims({ networkId, repoId, packIds });
    } catch {
      answer = { ok: false, code: "not_found", error: "unreachable" };
    }
    if (!answer.ok) {
      networks.push({ networkId, available: false, recorded: false, member: null, paused: false });
      continue;
    }
    networks.push({
      networkId,
      available: true,
      recorded: answer.recorded,
      member: answer.member,
      paused: answer.paused,
    });
    for (const claim of answer.packs) claims.set(claim.packId, claim);
  }

  const stored = new Map<string, { pack: boolean; idx: boolean }>();
  for (let i = 0; i < page.length; i += HEADS_AT_ONCE)
    await Promise.all(
      page.slice(i, i + HEADS_AT_ONCE).map(async (row) => {
        const [pack, idx] = await Promise.all(
          (["pack", "idx"] as const).map((file) => {
            metrics.count("r2.class_b", { bucket: "fyrden-git", op: "head" });
            return bucket.head(packObjectKey(row.network_id, row.pack_id, file));
          }),
        );
        stored.set(row.pack_id, { pack: pack !== null, idx: idx !== null });
      }),
    );

  const members = new Map(networks.map((n) => [n.networkId, n]));
  const packs = page.map((row): ReconciledPack => {
    const problems: ReconciliationProblem[] = [];
    const bytes = stored.get(row.pack_id);
    if (!bytes?.pack) problems.push("pack_missing");
    if (!bytes?.idx) problems.push("idx_missing");
    const network = members.get(row.network_id);
    const claim = claims.get(row.pack_id);
    if (!network?.available || !claim) problems.push("network_unavailable");
    else if (claim.network === "unknown") {
      if (row.origin === "borrowed") problems.push("borrowed_unknown");
    } else {
      if (claim.network === "deleted") problems.push("network_deleted");
      if (claim.deletion === "pending") problems.push("deletion_pending");
      if (claim.deletion === "fenced") problems.push("deletion_fenced");
      if (network.member === null) problems.push("not_member");
      if (!claim.claimed && claim.network !== "deleted") problems.push("not_claimed");
    }
    return {
      packId: row.pack_id,
      networkId: row.network_id,
      origin: row.origin,
      state: row.state,
      ok: problems.length === 0,
      problems,
    };
  });
  const unverified: UnverifiedReason[] = [];
  if (deps.epochGen !== input.expectedEpoch) unverified.push("epoch_mismatch");
  if (input.directoryDeleted || deps.deleted()) unverified.push("repository_deleted");
  if (reclaim?.state !== "done" || reclaim.epochGen !== input.expectedEpoch)
    unverified.push("reclaim_unfinished");
  if (!packs.every((p) => p.ok)) unverified.push("pack_problems");
  return {
    epochGen: deps.epochGen,
    reclaim,
    networks,
    packs,
    next: rows.length > limit ? (page.at(-1)?.pack_id ?? null) : null,
    verified: unverified.length === 0,
    unverified,
  };
}
