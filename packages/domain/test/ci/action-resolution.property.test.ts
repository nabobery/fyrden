// Properties of action resolution: a binding to a repository is never
// answered from another repository or from github.com, an untrusted run never
// resolves locally, and every reference the parser accepts gives at most one pair.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type ActionBinding,
  type ActionPair,
  actionPairs,
  type BoundRepository,
  decideAction,
  isBindingCandidate,
  type ResolutionContext,
} from "../../src/ci/action-resolution.js";
import { parseWorkflow } from "../../src/ci/parse.js";

const ids = fc.constantFrom("acct", "other", "repo-p", "repo-r", "repo-s");
const handles = fc.constantFrom("acct", "Acct", "other", "x_y", "");
const names = fc.constantFrom("tools", "Tools", "x.git", "other");

const pairs: fc.Arbitrary<ActionPair> = fc.record({
  owner: handles,
  name: names,
  refs: fc.constant(["v1"]),
  bindable: fc.boolean(),
});

const repositories: fc.Arbitrary<BoundRepository> = fc.record({
  state: fc.constantFrom("active", "deleting", "deleted"),
  ownerId: ids,
  ownerHandle: handles,
  ownerType: fc.constantFrom("user", "org"),
  name: names,
  actionsAccess: fc.constantFrom("none", "user", "organization"),
  transferring: fc.boolean(),
  lastTransfer: fc.option(fc.constantFrom("t1", "t2"), { nil: null }),
});

const bindings: fc.Arbitrary<ActionBinding> = fc.oneof(
  fc.constant({ kind: "none" } as const),
  fc.constant({ kind: "github" } as const),
  fc.record({ kind: fc.constant("repo" as const), repoId: ids, repository: repositories }),
  fc.record({ kind: fc.constant("repo" as const), repoId: ids }),
);

const contexts: fc.Arbitrary<ResolutionContext> = fc.record({
  accountId: ids,
  accountHandle: handles,
  runOwnerId: ids,
  runRepoId: ids,
  fork: fc.boolean(),
  forgeActions: fc.boolean(),
  deliveryStopped: fc.boolean(),
  runnerDedicated: fc.boolean(),
});

const asciiCase = (text: string) =>
  fc
    .array(fc.boolean(), { minLength: text.length, maxLength: text.length })
    .map((upper) => [...text].map((c, i) => (upper[i] ? c.toUpperCase() : c)).join(""));

const localScenarios: fc.Arbitrary<Scenario & { binding: { repository: BoundRepository } }> = fc
  .record({
    shared: fc.boolean(),
    ownerType: fc.constantFrom("user" as const, "org" as const),
    handleCase: asciiCase("acct"),
    nameCase: asciiCase("tools"),
    lastTransfer: fc.option(fc.constantFrom("t1", "t2"), { nil: null }),
    forgeActions: fc.boolean(),
  })
  .map((s) => {
    const repoId = s.shared ? "repo-r" : "repo-p";
    const repository: BoundRepository = {
      state: "active",
      ownerId: "acct-id",
      ownerHandle: s.handleCase,
      ownerType: s.ownerType,
      name: s.nameCase,
      actionsAccess: s.shared ? (s.ownerType === "user" ? "user" : "organization") : "none",
      transferring: false,
      lastTransfer: s.lastTransfer,
    };
    const ctx: ResolutionContext = {
      accountId: "acct-id",
      accountHandle: "acct",
      runOwnerId: "acct-id",
      runRepoId: "repo-p",
      fork: false,
      forgeActions: s.forgeActions,
      deliveryStopped: false,
      runnerDedicated: !s.shared,
    };
    const pair: ActionPair = { owner: "acct", name: "tools", refs: ["v1"], bindable: true };
    return { pair, binding: { kind: "repo", repoId, repository } as const, ctx, shared: s.shared };
  });

type Scenario = {
  pair: ActionPair;
  binding: { kind: "repo"; repoId: string; repository?: BoundRepository };
  ctx: ResolutionContext;
  shared: boolean;
};

const withRepo = (s: Scenario, change: Partial<BoundRepository>): Scenario =>
  s.binding.repository
    ? { ...s, binding: { ...s.binding, repository: { ...s.binding.repository, ...change } } }
    : s;

const flips: Record<string, (s: Scenario) => Scenario> = {
  deleting: (s) => withRepo(s, { state: "deleting" }),
  deleted: (s) => withRepo(s, { state: "deleted" }),
  transferring: (s) => withRepo(s, { transferring: true }),
  movedAway: (s) => withRepo(s, { ownerId: "other-id" }),
  renamed: (s) => withRepo(s, { name: "tools-v2" }),
  handleChanged: (s) => withRepo(s, { ownerHandle: "acct2" }),
  unicodeName: (s) => withRepo(s, { name: "tool\u017f" }),
  unshared: (s) => (s.shared ? withRepo(s, { actionsAccess: "none" }) : s),
  mismatchedShare: (s) =>
    s.shared
      ? withRepo(s, {
          actionsAccess: s.binding.repository?.ownerType === "user" ? "organization" : "user",
        })
      : s,
  gone: (s) => ({ ...s, binding: { kind: "repo", repoId: s.binding.repoId } }),
  fork: (s) => ({ ...s, ctx: { ...s.ctx, fork: true } }),
  formerOwner: (s) => ({ ...s, ctx: { ...s.ctx, runOwnerId: "old-id" } }),
  paused: (s) => ({ ...s, ctx: { ...s.ctx, deliveryStopped: true } }),
};

describe("decideAction over correlated scenarios", () => {
  it("resolves a valid binding locally, to its repository, whatever the ASCII case", () => {
    fc.assert(
      fc.property(localScenarios, (s) => {
        expect(decideAction(s.pair, s.binding, s.ctx)).toEqual({
          kind: "local",
          repoId: s.binding.repoId,
          ownerId: "acct-id",
          lastTransfer: s.binding.repository.lastTransfer,
          owner: s.binding.repository.ownerHandle,
          name: s.binding.repository.name,
        });
      }),
    );
  });

  it("fails closed, never local and never github.com, when any one guard breaks", () => {
    fc.assert(
      fc.property(localScenarios, fc.constantFrom(...Object.keys(flips)), (s, flip) => {
        const changed = flips[flip]?.(s) ?? s;
        if (changed === s) return;
        const outcome = decideAction(changed.pair, changed.binding, changed.ctx);
        expect(outcome.kind).toBe("unavailable");
      }),
      { numRuns: 500 },
    );
  });

  it("waits for a dedicated runner for an unshared own-repository action, and only then", () => {
    fc.assert(
      fc.property(localScenarios, (s) => {
        const outcome = decideAction(s.pair, s.binding, { ...s.ctx, runnerDedicated: false });
        expect(outcome.kind).toBe(s.shared ? "local" : "wait");
      }),
    );
  });
});

describe("decideAction properties", () => {
  it("never sends a pair bound to a repository to github.com", () => {
    fc.assert(
      fc.property(pairs, bindings, contexts, (p, binding, ctx) => {
        if (binding.kind !== "repo") return;
        expect(decideAction(p, binding, ctx).kind).not.toBe("github");
      }),
    );
  });

  it("never resolves locally, or binds, for a fork run or a run of a former owner", () => {
    fc.assert(
      fc.property(pairs, bindings, contexts, (p, binding, ctx) => {
        if (!ctx.fork && ctx.runOwnerId === ctx.accountId) return;
        expect(["local", "wait"]).not.toContain(decideAction(p, binding, ctx).kind);
        expect(isBindingCandidate(p, ctx)).toBe(false);
      }),
    );
  });

  it("never binds a pair no forge repository could sit at", () => {
    fc.assert(
      fc.property(pairs, contexts, (p, ctx) => {
        if (!p.bindable) expect(isBindingCandidate(p, ctx)).toBe(false);
      }),
    );
  });
});

const encoder = new TextEncoder();
const asciiFold = (text: string) => text.replace(/[A-Z]/g, (c) => c.toLowerCase());
const nameChar = fc.constantFrom(..."aZz09-_.".split(""));
const referenceChar = fc.constantFrom(..."aZ09-_.:/@$+\u212a\u017f\u0130\u00df".split(""));
const references = fc.oneof(
  fc.string({ unit: referenceChar, minLength: 1, maxLength: 24 }),
  fc
    .tuple(
      fc.string({ unit: referenceChar, minLength: 1, maxLength: 8 }),
      fc.string({ unit: referenceChar, minLength: 1, maxLength: 8 }),
      fc.string({ unit: referenceChar, maxLength: 8 }),
    )
    .map(([o, r, rest]) => `${o}/${r}@${rest}`),
  fc
    .tuple(
      fc.string({ unit: nameChar, minLength: 1, maxLength: 12 }),
      fc.string({ unit: nameChar, minLength: 1, maxLength: 12 }),
      fc.option(fc.string({ unit: nameChar, minLength: 1, maxLength: 8 }), { nil: undefined }),
      fc.string({ unit: nameChar, minLength: 1, maxLength: 8 }),
    )
    .map(([o, r, path, ref]) => `${o}/${r}${path ? `/${path}` : ""}@${ref}`),
  fc.string({ unit: nameChar, minLength: 1, maxLength: 8 }).map((p) => `./${p}`),
  fc.string({ unit: nameChar, minLength: 1, maxLength: 8 }).map((p) => `docker://${p}`),
);

describe("actionPairs over parsed references", () => {
  it("gives one pair or none for each reference the parser accepts", () => {
    fc.assert(
      fc.property(references, (reference) => {
        const text = `on: push\njobs:\n  j:\n    runs-on: x\n    steps:\n      - uses: ${JSON.stringify(reference)}\n`;
        const parsed = parseWorkflow("w.yml", encoder.encode(text));
        if (!parsed.ok) return;
        const found = actionPairs(parsed.workflow, "j");
        expect(found.length).toBeLessThanOrEqual(1);
        const local = reference.startsWith("./") || reference.startsWith("docker://");
        expect(found.length).toBe(local ? 0 : 1);
        for (const p of found) {
          expect(`${p.owner}/${p.name}`).not.toMatch(/[A-Z]/);
          expect(asciiFold(reference).startsWith(`${p.owner}/${p.name}`)).toBe(true);
          if (p.bindable) expect(`${p.owner}/${p.name}`).toMatch(/^[\x20-\x7e]+$/);
          expect(p.refs).toHaveLength(1);
        }
      }),
      { numRuns: 500 },
    );
  });
});
