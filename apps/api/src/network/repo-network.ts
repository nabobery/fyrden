import type { JobHandler, RefActor, RepoGitStorage } from "@fyrden/adapters-cloudflare/git";
import type { Logger } from "@fyrden/adapters-cloudflare/obs";
import type { BlockCache, Oid } from "@fyrden/git-core";
import type { MaintenancePolicy } from "../git/maintenance/policy.js";
import type { RewriteOutcome } from "../git/maintenance/rewrite.js";
import {
  type BeginDetachResult,
  beginDetach,
  type DetachHooks,
  type DetachLimits,
  type DetachOperation,
  type DetachRefusal,
  type DetachStatus,
  detachHandler,
  detachStatus,
  detachTooLarge,
  type ResumeDetachResult,
  refuseDetach,
  restartDetachAfterRestore,
  resumeDetach,
  startedDetach,
} from "./detach.js";
import {
  commitPage,
  condemnShared,
  exportForFork,
  finishFork,
  importCommits,
  initFork,
  networkSnapshot,
  registeredPacks,
} from "./member.js";
import { detachNotifier } from "./repo-client.js";
import type {
  CommitPage,
  CondemnAnswer,
  ExportedRef,
  ForkExport,
  ForkExportResult,
  MemberPack,
  ViewPack,
} from "./types.js";
import {
  type CompactSliceInput,
  compactBorrowedSlice,
  isDetaching,
  swapCompactedView,
} from "./view-cap.js";

export interface RepoNetworkWiring {
  readonly git: RepoGitStorage;
  readonly env: Env;
  readonly repoId: () => string;
  readonly blocks: () => BlockCache;
  readonly policy: () => MaintenancePolicy;
  readonly log: () => Logger;
  readonly detachHooks: () => DetachHooks;
  /** What the repository keeps besides what its refs reach. */
  readonly roots: () => readonly Oid[];
  /**
   * Further roots kept only if a pack it reads holds them (its CI runs'
   * commits, some of which may be gone): one missing is skipped.
   */
  readonly heldRoots?: () => readonly Oid[];
}

/** Most commit rows one page of a fork's graph copy carries. Proposed. */
export const MAX_COMMIT_PAGE = 5_000;

/** One step of a fork's graph copy: pages from `parentId`, from `frontier` on. */
export interface CopyStepInput {
  readonly parentId: string;
  readonly frontier: readonly string[];
  readonly pageSize: number;
  /** Most pages (calls to the parent's object) this step makes. */
  readonly maxCalls: number;
  /** Wall time after which no new page starts. */
  readonly budgetMs: number;
}

export interface CopyStep {
  /** Where the next step starts; empty when the copy is complete. */
  readonly frontier: string[];
  readonly copied: number;
  readonly pages: number;
}

export class RepoNetwork {
  constructor(private readonly wiring: RepoNetworkWiring) {}

  get #git(): RepoGitStorage {
    return this.wiring.git;
  }

  /**
   * The export for a fork joining `networkId`, refused while the repository
   * is detaching or in another network. Checked in the same synchronous
   * block as the export reads its packs and refs.
   */
  async exportForForkIn(
    networkId: string,
    holder: string,
    ttlMs: number,
  ): Promise<ForkExportResult> {
    const git = this.#git;
    if (isDetaching(git) || git.networkId() !== networkId)
      return {
        ok: false,
        code: "parent_detaching",
        error: "The parent is leaving its fork network.",
      };
    return { ok: true, export: await exportForFork(git, this.wiring.blocks(), holder, ttlMs) };
  }

  exportForFork(holder: string, ttlMs: number): Promise<ForkExport> {
    return exportForFork(this.#git, this.wiring.blocks(), holder, ttlMs);
  }

  commitPage(frontier: readonly string[], limit: number): CommitPage {
    return commitPage(this.#git, frontier, Math.max(1, Math.min(limit, MAX_COMMIT_PAGE)));
  }

  initFork(input: { networkId: string; head: string | null; packs: readonly ViewPack[] }): void {
    initFork(this.#git, input);
  }

  /**
   * One bounded step of a fork's graph copy, run by the fork's object: it
   * asks the parent's object for pages of verified commit rows and stores
   * them, until the copy is complete or the step has made `maxCalls` calls
   * or used its time (at least one page per step). Each call of this method
   * is its own invocation with its own budget of calls to other objects;
   * the caller continues from the returned frontier.
   */
  async copyGraphStep(input: CopyStepInput): Promise<CopyStep> {
    const git = this.#git;
    const parent = this.wiring.env.REPO.getByName(input.parentId);
    const deadline = git.context.now() + input.budgetMs;
    let frontier = [...input.frontier];
    let copied = 0;
    let pages = 0;
    while (
      frontier.length > 0 &&
      pages < Math.max(1, input.maxCalls) &&
      (pages === 0 || git.context.now() < deadline)
    ) {
      const page = await parent.forkCommitPage(frontier, input.pageSize);
      pages++;
      if (page.rows.length > 0) importCommits(git, page.rows);
      copied += page.rows.length;
      frontier = [...page.frontier];
    }
    return { frontier, copied, pages };
  }

  finishFork(refs: readonly ExportedRef[], actor?: RefActor): void {
    finishFork(this.#git, refs, actor);
  }

  compactSlice(input: CompactSliceInput): Promise<{ runId: string; outcome: RewriteOutcome }> {
    return compactBorrowedSlice(this.#git, this.wiring.policy(), this.wiring.blocks(), input);
  }

  swapCompacted(output: string, sources: readonly string[]): ViewPack {
    return swapCompactedView(this.#git, output, sources);
  }

  networkSnapshot(networkId: string, claimSeq: number): MemberPack[] {
    return networkSnapshot(this.#git, networkId, claimSeq);
  }

  condemnShared(
    packIds: readonly string[],
    claim: { readonly networkId: string; readonly seq: number },
  ): CondemnAnswer {
    return condemnShared(this.#git, packIds, claim);
  }

  registeredPacks(packIds: readonly string[]): string[] {
    return registeredPacks(this.#git, packIds);
  }

  detachTooLarge(limits: DetachLimits): DetachRefusal | undefined {
    return detachTooLarge(this.#git, limits);
  }

  startedDetach(newNetworkId: string, operation?: DetachOperation): BeginDetachResult | undefined {
    return startedDetach(this.#git, newNetworkId, operation);
  }

  refuseDetach(refusal: DetachRefusal, operation?: DetachOperation): BeginDetachResult {
    return refuseDetach(this.#git, refusal, operation);
  }

  beginDetach(newNetworkId: string, operation?: DetachOperation): BeginDetachResult {
    return beginDetach(this.#git, newNetworkId, operation);
  }

  detachHandler(): JobHandler {
    return detachHandler(this.#git, {
      policy: this.wiring.policy,
      log: this.wiring.log(),
      blocks: this.wiring.blocks,
      hooks: this.wiring.detachHooks,
      roots: this.wiring.roots,
      ...(this.wiring.heldRoots && { heldRoots: this.wiring.heldRoots }),
      notify: detachNotifier(this.wiring.env, this.wiring.repoId, this.wiring.detachHooks),
    });
  }

  detachStatus(): DetachStatus | undefined {
    return detachStatus(this.#git);
  }

  resumeDetach(options: { readonly fromStart?: boolean }): ResumeDetachResult {
    return resumeDetach(this.#git, options);
  }

  restartDetachAfterRestore(): void {
    restartDetachAfterRestore(this.#git);
  }
}
