import { readGrantLinks } from "@fyrden/adapters-cloudflare/auth";
import type { RepoGitStorage } from "@fyrden/adapters-cloudflare/git";
import type { Metrics } from "@fyrden/adapters-cloudflare/obs";
import {
  type CheckSummary,
  candidateFacts,
  checkFactState,
  checkNameKey,
  type MergeContext,
  principalTypeOf,
  REPO_ROLES,
  type RepoRole,
  type RequiredStatusCheck,
  requiredCheckOutcomes,
  requiredChecksOn,
  type StatusCheckFacts,
} from "@fyrden/domain";
import {
  type BlockCache,
  bytesBody,
  encodePushResponse,
  failAtomically,
  liveCommands,
  type Oid,
  oidToHex,
  type PackId,
  planPush,
  readPushBody,
} from "@fyrden/git-core";
import { openLiveReader, ReadBudgetError } from "../../git/live-reader.js";
import type { RepoPush } from "../../git/push/repo-push.js";
import { type SignedFact, verdicts } from "../../signing/verification.js";
import type { AclPurpose, RepoAcl } from "./acl.js";
import { BROWSE_POLICY } from "./browse.js";
import {
  type CodeOwnerDemand,
  checkPushRules,
  codeOwnerDemand,
  countedApprovals,
  hasPrecheckRules,
  hasRequiredChecks,
  precheckPushRules,
  type RuleSnapshot,
  requiredChecksFor,
} from "./push-rules.js";
import type { RepoRulesets } from "./rulesets.js";
import { factOf } from "./signature.js";

/*
 * Who may write what, decided from the repository's ACL snapshot and its
 * rulesets: a principal's effective role (the weakest of its own and its
 * ceilings', the owners capping an agent or a delegation grant), and the
 * rulesets' judgement of the ref updates a write asks for, before anything
 * is stored and again at the commit point.
 */

/** Principals one directory query looks up (D1 binds at most 100 parameters). */
const OWNER_BATCH = 50;

/** Principals one activity query reads, as one JSON array. */
export const ACTIVE_BATCH = 1_000;

/**
 * Principals one read of a pull request's reviewers' activity covers at
 * most (20 queries): the reviewers that can matter, their roots and the
 * agents their reviews went through. Proposed.
 */
export const MAX_ACTIVITY_PRINCIPALS = 20_000;

/** Directory reads one request shares across the pull requests it judges: each read once. */
export interface ActivityMemo {
  /** Principals whose activity was read, active or not. */
  readonly read: Set<string>;
  readonly active: Map<string, string[]>;
  readonly ceilings: Map<string, Promise<string[]>>;
}

export const activityMemo = (): ActivityMemo => ({
  read: new Set(),
  active: new Map(),
  ceilings: new Map(),
});

/** Stands for a commit not made yet in a ruleset precheck (only the update's kind matters there). */
export const ZERO_ID = "0".repeat(40);

export interface AuthorityDeps {
  readonly git: RepoGitStorage;
  /** The Worker's bindings, read at each use (tests may replace them). */
  readonly env: () => Env;
  readonly acl: RepoAcl;
  readonly rulesets: () => RepoRulesets;
  readonly memoryBlocks: () => BlockCache;
  /** The check summaries of commits, read in the object with no await. */
  readonly checks: () => CheckReader;
  /** For tests: run between the commit point's check and the commit's transaction. */
  readonly hooks?: () => PushRuleHooks;
}

/** What the rules read of a commit's checks: every publisher's summary of the named checks. */
export interface CheckReader {
  summariesFor(sha: string, names: readonly string[]): CheckSummary[];
}

/** A pull request's required checks, judged on its head (see `pullRequiredChecks`). */
export interface RequiredChecksView {
  readonly headSha: string;
  readonly strict: boolean;
  readonly checks: readonly {
    readonly check: RequiredStatusCheck;
    readonly rulesets: readonly string[];
    readonly state: "passed" | "pending" | "failing" | "expected";
    readonly deciding: readonly {
      readonly kind: "status" | "check";
      readonly source: string;
      readonly state: "passed" | "pending" | "failing";
      readonly detailsUrl: string | null;
    }[];
  }[];
}

export interface PushRuleHooks {
  /** Awaited once a push's rules were checked, before its commit. */
  afterChecked?: () => Promise<void>;
}

/**
 * The stamp of the summaries `checks` count on a commit: those of their
 * names from their sources (from any when a check names none), so a
 * publisher no requirement counts changes nothing.
 */
function checksStamp(checks: readonly RequiredStatusCheck[], facts: StatusCheckFacts): string {
  const counted = new Map<string, CheckSummary>();
  for (const check of checks)
    for (const row of candidateFacts(check, facts))
      counted.set(JSON.stringify([checkNameKey(row.name), row.source]), row);
  return JSON.stringify(
    [...counted.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, r]) => [key, r.kind, r.attempt, r.statusId, r.status, r.conclusion]),
  );
}

export class RepoAuthority {
  constructor(private readonly deps: AuthorityDeps) {}

  /**
   * Whether a merge into `ref` by `principal` (under `grantId`) is asked
   * for code owners' review by its rules: by an applicable `active` rule,
   * only by `evaluate` ones, or not at all (a bypass included).
   */
  async codeOwnerDemand(
    principal: string,
    grantId: string | null,
    ref: string,
  ): Promise<CodeOwnerDemand | null> {
    const ceilings = await this.rolesPulled(principal, grantId);
    return codeOwnerDemand(
      this.#ruleSnapshot(principal, ceilings).snapshot,
      principal,
      grantId !== null,
      ref,
    );
  }

  /** The principal's effective role now: the weakest of its own and its `ceilings`'. */
  roleNow(principal: string, ceilings: readonly string[]): RepoRole | null {
    return effectiveRole((id, min) => this.deps.acl.allows(id, min), principal, ceilings);
  }

  /** `roleNow` for many principals from one read of the current snapshot. */
  rolesNow(
    purpose: AclPurpose = "write",
  ): (principal: string, ceilings: readonly string[]) => RepoRole | null {
    const allows = this.deps.acl.allowsNow(purpose);
    return (principal, ceilings) => effectiveRole(allows, principal, ceilings);
  }

  /**
   * Owners whose roles cap a write's: the agents' owners of its delegation
   * grant's chain, or an agent's own owner; none for a user's own token.
   * From the directory's primary (a grant or an owner may change at any time).
   */
  ceilingsOf(principal: string, grantId: string | null, memo?: ActivityMemo): Promise<string[]> {
    const key = `${principal}:${grantId ?? ""}`;
    const known = memo?.ceilings.get(key);
    if (known) return known;
    const read = ceilingsOf(this.deps.env(), principal, grantId, this.deps.git.context.metrics);
    memo?.ceilings.set(key, read);
    return read;
  }

  /**
   * Which of `principals` are active (not disabled, nor, for an agent, its
   * owner: a suspended user's approvals stop counting at once), each with
   * the owners capping it (an agent's own owner; none for a user), from the
   * directory's primary in batches, with all their roles pulled fresh: a
   * few queries however many principals there are.
   */
  async activeOwnersPulled(
    principals: readonly string[],
    memo?: ActivityMemo,
    purpose: AclPurpose = "write",
  ): Promise<Map<string, string[]>> {
    const owners = new Map<string, string[]>();
    if (principals.length === 0) return owners;
    const unique = [...new Set(principals)].filter((id) => !memo?.read.has(id));
    if (unique.length > 0) {
      const db = this.deps.env().DIRECTORY.withSession("first-primary");
      // As one JSON array a query (one bound parameter), so reviewers, their roots and the agents
      // their reviews went through cost a query a thousand, within Free's 50 a request.
      for (let at = 0; at < unique.length; at += ACTIVE_BATCH) {
        const batch = unique.slice(at, at + ACTIVE_BATCH);
        this.deps.git.context.metrics.count("d1.query", { db: "directory", op: "active_owners" });
        const { results } = await db
          .prepare(
            `SELECT p.id, p.owner_id FROM principals p LEFT JOIN principals o ON o.id = p.owner_id
             WHERE p.id IN (SELECT value FROM json_each(?)) AND p.disabled_at IS NULL
               AND o.disabled_at IS NULL`,
          )
          .bind(JSON.stringify(batch))
          .all<{ id: string; owner_id: string | null }>();
        for (const row of results)
          owners.set(
            row.id,
            principalTypeOf(row.id) === "agent" && row.owner_id ? [row.owner_id] : [],
          );
      }
    }
    if (memo) {
      for (const id of unique) memo.read.add(id);
      for (const [id, of] of owners) memo.active.set(id, of);
      for (const id of new Set(principals)) {
        const of = memo.active.get(id);
        if (of) owners.set(id, of);
      }
    }
    for (const id of new Set([...owners.keys(), ...[...owners.values()].flat()]))
      await this.deps.acl.roleOf(id, purpose);
    return owners;
  }

  /**
   * Of a pull request's picked `reviews`, those that can matter: whose
   * root or whose reviewer has at least write by its own role in the ACL
   * snapshot (pulled within the window for `purpose`, write by default), as counting goes by
   * root and ownership by reviewer; and which of them, their roots and the
   * agents they went through are active (`activeOwnersPulled`); and the
   * roots and reviewers of the reviews left out (whose writing later must
   * stop a decision made without them). Undefined when that is more than
   * `max` principals: nothing is read then.
   */
  async reviewerActivity<
    R extends {
      readonly reviewerId: string;
      readonly reviewerRoot: string;
      readonly actChain: readonly string[];
    },
  >(
    reviews: readonly R[],
    max = MAX_ACTIVITY_PRINCIPALS,
    memo?: ActivityMemo,
    purpose: AclPurpose = "write",
  ): Promise<{ kept: R[]; left: string[]; active: Map<string, string[]> } | undefined> {
    if (reviews.length === 0) return { kept: [], left: [], active: new Map() };
    if (purpose === "write") await this.deps.acl.pullForWrite();
    else await this.deps.acl.refresh();
    const writes = this.writersNow(purpose);
    const kept: R[] = [];
    const left = new Set<string>();
    for (const r of reviews)
      if (writes(r.reviewerRoot) || writes(r.reviewerId)) kept.push(r);
      else left.add(r.reviewerRoot).add(r.reviewerId);
    const principals = new Set(kept.flatMap((r) => [r.reviewerRoot, r.reviewerId, ...r.actChain]));
    if (principals.size > max) return undefined;
    return {
      kept,
      left: [...left],
      active:
        principals.size === 0
          ? new Map()
          : await this.activeOwnersPulled([...principals], memo, purpose),
    };
  }

  /**
   * Whether a principal has at least write by its own role, for many from
   * one read of the current snapshot.
   */
  writersNow(purpose: AclPurpose = "write"): (principal: string) => boolean {
    const allows = this.deps.acl.allowsNow(purpose);
    return (principal) => allows(principal, "write");
  }

  /**
   * Of `principals`, those being deleted or deleted (a review requested of
   * one holds a place no one can take back by name: their handle is gone),
   * from the directory's primary in batches.
   */
  async deletedOf(principals: readonly string[]): Promise<Set<string>> {
    const deleted = new Set<string>();
    const unique = [...new Set(principals)];
    const db = this.deps.env().DIRECTORY.withSession("first-primary");
    for (let at = 0; at < unique.length; at += OWNER_BATCH) {
      const batch = unique.slice(at, at + OWNER_BATCH);
      this.deps.git.context.metrics.count("d1.query", {
        db: "directory",
        op: "deleted_principals",
      });
      const { results } = await db
        .prepare(
          `SELECT id FROM principals WHERE id IN (${batch.map(() => "?").join(", ")})
             AND lifecycle IN ('deleting', 'deleted')`,
        )
        .bind(...batch)
        .all<{ id: string }>();
      for (const row of results) deleted.add(row.id);
    }
    return deleted;
  }

  /** A write's ceilings, with the principal's and their roles pulled fresh (one snapshot serves all). */
  async rolesPulled(principal: string, grantId: string | null): Promise<string[]> {
    const ceilings = await this.ceilingsOf(principal, grantId);
    for (const id of [principal, ...ceilings]) await this.deps.acl.roleOf(id, "write");
    return ceilings;
  }

  /**
   * Whether `principalId` is still active (it and, for an agent, its
   * owner not disabled), read from the directory's primary: a role it was
   * granted outlives its disabling.
   */
  async principalActive(principalId: string): Promise<boolean> {
    const row = await this.deps
      .env()
      .DIRECTORY.withSession("first-primary")
      .prepare(
        `SELECT p.disabled_at, o.disabled_at AS owner_disabled_at FROM principals p
         LEFT JOIN principals o ON o.id = p.owner_id WHERE p.id = ?`,
      )
      .bind(principalId)
      .first<{ disabled_at: number | null; owner_disabled_at: number | null }>();
    return row !== null && row.disabled_at === null && row.owner_disabled_at === null;
  }

  /**
   * What a push's rules read, taken at once: the rulesets (with their
   * version), HEAD and the pusher's effective role (the weakest of its own
   * and its `ceilings`', so an agent's bypass is never its owner's above),
   * and a stamp of them that the commit's transaction compares.
   */
  #ruleSnapshot(
    principal: string,
    ceilings: readonly string[] = [],
  ): { snapshot: RuleSnapshot; stamp: string } {
    const { version, rulesets } = this.deps.rulesets().current();
    const head = this.deps.git.refStore.head();
    const role = this.roleNow(principal, ceilings);
    return {
      snapshot: { rulesets: rulesets.map((r) => r.ruleset), head, role },
      stamp: JSON.stringify([version, head, role]),
    };
  }

  /** The rulesets' refusal of ref updates a write or upload session asks for, before anything is stored. */
  async precheckUpdates(
    principal: string,
    updates: readonly {
      readonly ref: string;
      readonly old: string | null;
      readonly new: string | null;
    }[],
    /** The delegation grant the write is made under (an agent acts for `principal`); null for none. */
    grantId: string | null,
    /** A default branch the write sets as it commits (an import's). */
    head?: string,
    /** The pull request the write merges, for its `pull_request` rules. */
    merge?: MergeContext,
  ): Promise<string | undefined> {
    const rulesets = this.deps.rulesets();
    // A merge's required checks are known before it is made: those of its head.
    const mergeChecks = merge !== undefined && hasRequiredChecks(rulesets);
    if (!hasPrecheckRules(rulesets) && !mergeChecks) return undefined;
    const ceilings = await this.rolesPulled(principal, grantId);
    const delegated = grantId !== null;
    const { snapshot } = this.#ruleSnapshot(principal, ceilings);
    const merged = updates[0];
    const required =
      mergeChecks && merged
        ? requiredChecksFor(snapshot, {
            principal,
            delegated,
            ref: merged.ref,
            head,
            kind: "update",
          })
        : undefined;
    const statusChecks =
      merge && required && required.all.length > 0
        ? this.#facts(merge.approvals.headSha, required.all)
        : undefined;
    const refusals = precheckPushRules(
      snapshot,
      principal,
      updates.map((u, index) => ({
        index,
        name: u.ref,
        kind: u.old === null ? "create" : u.new === null ? "delete" : "update",
      })),
      delegated,
      head,
      merge,
      statusChecks,
    );
    return refusals.size === 0 ? undefined : [...refusals.values()].join("; ");
  }

  /**
   * The rulesets' check of a push's commands before its body is stored
   * (`head` is the start of the body): the git response refusing it when no
   * command may go on; otherwise the push goes on, and its refused commands
   * are refused again at its commit. A head that does not hold the whole
   * command section is not checked here.
   */
  async precheckPush(
    uploadId: string,
    head: Uint8Array,
  ): Promise<{ ok: true } | { ok: false; response: Uint8Array }> {
    const { git } = this.deps;
    const upload = git.uploads.get(uploadId);
    if (!upload) return { ok: true };
    let plan: ReturnType<typeof planPush>;
    try {
      const { request } = await readPushBody(bytesBody(head), { pushOptionsAdvertised: true });
      plan = planPush(request, git.refStore.readRefsSync());
    } catch {
      return { ok: true };
    }
    const live = liveCommands(plan);
    const ceilings = await this.rolesPulled(upload.principal, upload.grantId);
    const refusals = precheckPushRules(
      this.#ruleSnapshot(upload.principal, ceilings).snapshot,
      upload.principal,
      live.map((cmd) => ({ index: cmd.index, name: cmd.name as string, kind: cmd.kind })),
      upload.grantId !== null,
    );
    const messages: string[] = [];
    for (const cmd of live) {
      const refusal = refusals.get(cmd.index);
      if (refusal === undefined) continue;
      cmd.error = refusal;
      messages.push(`error: ${refusal}`);
    }
    failAtomically(plan);
    if (liveCommands(plan).length > 0) return { ok: true };
    return {
      ok: false,
      response: encodePushResponse(
        { unpackError: undefined, commands: plan.commands },
        plan.capabilities,
        messages,
      ),
    };
  }

  /** The rulesets at a push's commit point (see `RepoPush.rules`). */
  pushRules(): NonNullable<RepoPush["rules"]> {
    const { git } = this.deps;
    return {
      check: async (input) => {
        // The pusher's effective role pulled fresh; then everything the
        // check reads, and its stamp, taken together with no await between them.
        const ceilings = await this.rolesPulled(input.principal, input.grantId);
        const { snapshot, stamp } = this.#ruleSnapshot(input.principal, ceilings);
        const checks = this.#commandChecks(snapshot, input);
        const signatures = this.#signatureReader(input.packs);
        let checked: Awaited<ReturnType<typeof checkPushRules>>;
        try {
          checked = await checkPushRules(
            {
              git,
              signatures: (oids) => signatures.facts(oids),
              verdicts: (facts) =>
                verdicts({ env: this.deps.env(), metrics: git.context.metrics }, facts),
            },
            snapshot,
            { ...input, delegated: input.grantId !== null, statusChecks: checks.facts },
          );
        } finally {
          signatures.release();
        }
        this.deps.rulesets().recordEvaluated(input.uploadId, input.principal, checked.evaluated);
        await this.deps.hooks?.().afterChecked?.();
        const { refusals } = checked;
        // A merge is one update: the approvals its rules count, from this same snapshot.
        const merged = input.merge && input.commands[0]?.name;
        return {
          stamp,
          refreshAccess: async () => {
            for (const principal of [input.principal, ...ceilings])
              await this.deps.acl.roleOf(principal, "write");
          },
          restamp: () => this.#ruleSnapshot(input.principal, ceilings).stamp,
          writable:
            snapshot.role !== null &&
            REPO_ROLES.indexOf(snapshot.role) >= REPO_ROLES.indexOf("write"),
          refusals,
          ...(checks.stamps.size > 0 && {
            checks: { stamps: checks.stamps, restamp: checks.restamp },
          }),
          ...(input.merge &&
            merged && {
              approvals: countedApprovals(snapshot, {
                principal: input.principal,
                delegated: input.grantId !== null,
                ref: merged,
                head: input.head,
                merge: input.merge,
              }),
            }),
        };
      },
    };
  }

  /** The checks the active rulesets on branch `baseRef` require, whoever merges. */
  requiredOn(baseRef: string): ReturnType<typeof requiredChecksOn> {
    const { rulesets } = this.deps.rulesets().current();
    const head = this.deps.git.refStore.head();
    return requiredChecksOn(
      rulesets.map((r) => r.ruleset),
      `refs/heads/${baseRef}`,
      head?.startsWith("refs/heads/") ? head.slice("refs/heads/".length) : null,
    );
  }

  /**
   * The checks the active rulesets on a pull request's base branch
   * require, judged on its head as a merge judges them (whoever merges).
   */
  pullRequiredChecks(pull: {
    readonly baseRef: string;
    readonly headSha: string;
  }): RequiredChecksView {
    const asked = this.requiredOn(pull.baseRef);
    const required = asked.checks.map((c) => c.check);
    const facts =
      required.length > 0 ? this.#facts(pull.headSha, required) : { sha: pull.headSha, checks: [] };
    const outcomes = requiredCheckOutcomes(required, facts);
    return {
      headSha: pull.headSha,
      strict: asked.strict,
      checks: asked.checks.map((c, i) => {
        const outcome = outcomes[i] as (typeof outcomes)[number];
        return {
          check: c.check,
          rulesets: c.rulesets,
          state: outcome.state,
          deciding: outcome.deciding.map((d) => ({
            kind: d.kind,
            source: d.source,
            state: checkFactState(d),
            detailsUrl: d.detailsUrl,
          })),
        };
      }),
    };
  }

  /** The summaries of `checks` on `sha`: one read for every publisher of their names. */
  #facts(sha: string, checks: readonly RequiredStatusCheck[]): StatusCheckFacts {
    const names = [...new Set(checks.map((c) => checkNameKey(c.context)))];
    return { sha, checks: this.deps.checks().summariesFor(sha, names) };
  }

  /**
   * The required checks of a push's commands, read with its rule snapshot
   * (no await between): for each command such a rule applies to, the
   * summaries of the commit that counts (its new tip; a merge's pull
   * request head), each commit's read once; and for those the active rules
   * ask, a stamp the commit's transaction takes again.
   */
  #commandChecks(
    snapshot: RuleSnapshot,
    input: Parameters<NonNullable<RepoPush["rules"]>["check"]>[0],
  ): {
    facts: Map<number, StatusCheckFacts>;
    stamps: Map<number, string>;
    restamp: (index: number) => string;
  } {
    // Each command's requirements and the commit they count on, then one read per commit.
    const asked = new Map<
      number,
      { sha: string; all: RequiredStatusCheck[]; active: RequiredStatusCheck[] }
    >();
    const bySha = new Map<string, RequiredStatusCheck[]>();
    for (const cmd of input.commands) {
      if (cmd.kind === "delete") continue;
      const required = requiredChecksFor(snapshot, {
        principal: input.principal,
        delegated: input.grantId !== null,
        ref: cmd.name,
        head: input.head,
        kind: cmd.kind,
      });
      if (required.all.length === 0) continue;
      // A merge's checks are its pull request head's, not those of the commit it makes.
      const sha = input.merge ? input.merge.approvals.headSha : oidToHex(cmd.newOid as Oid);
      asked.set(cmd.index, { sha, ...required });
      bySha.set(sha, [...(bySha.get(sha) ?? []), ...required.all]);
    }
    const read = new Map([...bySha].map(([sha, checks]) => [sha, this.#facts(sha, checks)]));
    const facts = new Map<number, StatusCheckFacts>();
    const stamps = new Map<number, string>();
    for (const [index, at] of asked) {
      const found = read.get(at.sha) as StatusCheckFacts;
      facts.set(index, found);
      if (at.active.length > 0) stamps.set(index, checksStamp(at.active, found));
    }
    return {
      facts,
      stamps,
      restamp: (index) => {
        const at = asked.get(index);
        return at && at.active.length > 0
          ? checksStamp(at.active, this.#facts(at.sha, at.active))
          : "";
      },
    };
  }

  /**
   * Reads the signature facts of commits from the live packs and a push's
   * own `packs`: one reader for a whole check, opened on its first use,
   * within one request's read budget (once it is spent, a commit not read
   * yet is left out, so refused). The caller releases it.
   */
  #signatureReader(packs: readonly PackId[]): {
    facts: (oids: readonly Oid[]) => Promise<Map<string, SignedFact>>;
    release: () => void;
  } {
    let opened: Promise<Awaited<ReturnType<typeof openLiveReader>>> | undefined;
    let spent = false;
    const open = () => {
      opened ??= openLiveReader(
        { git: this.deps.git, memoryBlocks: this.deps.memoryBlocks() },
        {
          deltaBaseCacheBytes: 4 * 1024 * 1024,
          maxCacheCalls: BROWSE_POLICY.cacheCalls,
          maxReads: BROWSE_POLICY.maxReads,
          extraPacks: packs,
        },
      );
      return opened;
    };
    return {
      facts: async (oids) => {
        const facts = new Map<string, SignedFact>();
        if (spent) return facts;
        try {
          const reader = await open();
          if (!reader) return facts;
          await reader.prefetch(oids);
          for (const oid of oids) {
            const object = await reader.readObject(oid);
            if (object?.type === "commit") facts.set(oidToHex(oid), await factOf(object.bytes));
          }
        } catch (error) {
          // Out of reads: what was read counts; the rest is unreadable, so refused.
          if (!(error instanceof ReadBudgetError)) throw error;
          spent = true;
        }
        return facts;
      },
      release: () => {
        void opened?.then((reader) => reader?.release()).catch(() => {});
      },
    };
  }
}

/**
 * Owners whose roles cap `principal`'s: the agents' owners of its
 * delegation grant's chain, or an agent's own owner; none for a user's own
 * token. From the directory's primary (a grant or an owner may change at
 * any time).
 */
export async function ceilingsOf(
  env: Pick<Env, "DIRECTORY">,
  principal: string,
  grantId: string | null,
  metrics: Metrics,
): Promise<string[]> {
  const db = env.DIRECTORY.withSession("first-primary");
  if (grantId !== null) {
    metrics.count("d1.query", { db: "directory", op: "token_grants" });
    return [...new Set((await readGrantLinks(db, grantId)).map((l) => l.owner_id))];
  }
  if (principalTypeOf(principal) !== "agent") return [];
  metrics.count("d1.query", { db: "directory", op: "agent_owner" });
  const row = await db
    .prepare("SELECT owner_id FROM principals WHERE id = ?")
    .bind(principal)
    .first<{ owner_id: string | null }>();
  return row?.owner_id ? [row.owner_id] : [];
}

/** The weakest of `principal`'s strongest role and its `ceilings`', as `allows` answers them. */
export function effectiveRole(
  allows: (principal: string, min: RepoRole) => boolean,
  principal: string,
  ceilings: readonly string[],
): RepoRole | null {
  const strongest = (id: string): RepoRole | null => {
    for (const role of [...REPO_ROLES].reverse()) if (allows(id, role)) return role;
    return null;
  };
  let role = strongest(principal);
  for (const id of ceilings) {
    const cap = strongest(id);
    if (cap === null || (role !== null && REPO_ROLES.indexOf(cap) < REPO_ROLES.indexOf(role)))
      role = cap;
  }
  return role;
}
