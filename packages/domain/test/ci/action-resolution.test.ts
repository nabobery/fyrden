import { describe, expect, it } from "vitest";
import {
  type ActionBinding,
  type ActionPair,
  actionPairs,
  type BoundRepository,
  bindingCandidates,
  decideAction,
  isBindingCandidate,
  pricedPairs,
  type ResolutionContext,
} from "../../src/ci/action-resolution.js";
import { parseWorkflow } from "../../src/ci/parse.js";
import type { Workflow } from "../../src/ci/workflow-schema.js";

const encoder = new TextEncoder();

function workflow(steps: string, otherJob = ""): Workflow {
  const parsed = parseWorkflow(
    "w.yml",
    encoder.encode(`on: push\njobs:\n  build:\n    runs-on: x\n    steps:\n${steps}${otherJob}`),
  );
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  return parsed.workflow;
}

const uses = (...refs: string[]) => refs.map((r) => `      - uses: ${r}\n`).join("");

describe("actionPairs", () => {
  it("lists each short-form pair once, case-folded, with every ref it uses", () => {
    const model = workflow(
      uses(
        "Acct/Tools@v1",
        "acct/tools/sub/dir@v2",
        "acct/TOOLS@v1",
        "actions/checkout@v4",
        "acct/tools@V1",
      ),
    );
    expect(actionPairs(model, "build")).toEqual([
      { owner: "acct", name: "tools", refs: ["v1", "v2", "V1"], bindable: true },
      { owner: "actions", name: "checkout", refs: ["v4"], bindable: true },
    ]);
  });

  it("folds ASCII case only, as the directory's NOCASE does, so a non-ASCII name is never bindable", () => {
    const kelvin = "\u212a";
    const model = workflow(uses(`Acct/${kelvin}@v1`, "acct/k@v2", `${kelvin}acct/tools@v3`));
    expect(actionPairs(model, "build")).toEqual([
      { owner: "acct", name: kelvin, refs: ["v1"], bindable: false },
      { owner: "acct", name: "k", refs: ["v2"], bindable: true },
      { owner: `${kelvin}acct`, name: "tools", refs: ["v3"], bindable: false },
    ]);
  });

  it("skips local and docker actions and run steps", () => {
    const model = workflow(
      `${uses("./local/action", "docker://alpine:3")}      - run: echo hi\n${uses("a/b@main")}`,
    );
    expect(actionPairs(model, "build")).toEqual([
      { owner: "a", name: "b", refs: ["main"], bindable: true },
    ]);
  });

  it("reads only the named job", () => {
    const model = workflow(
      uses("a/b@v1"),
      `  other:\n    runs-on: x\n    steps:\n      - uses: c/d@v1\n`,
    );
    expect(actionPairs(model, "build").map((p) => p.name)).toEqual(["b"]);
    expect(actionPairs(model, "other").map((p) => p.name)).toEqual(["d"]);
    expect(actionPairs(model, "missing")).toEqual([]);
  });

  it("marks a pair no forge repository could sit at as never bindable", () => {
    const model = workflow(
      uses(
        "bad_owner/tools@v1",
        "-lead/tools@v1",
        "a-very-long-owner-name-that-is-over-39-chars/x@v1",
        "acct/name.git@v1",
        "acct/has+plus@v1",
        "acct/ok.name_-1@v1",
      ),
    );
    expect(actionPairs(model, "build").map((p) => [p.owner, p.name, p.bindable])).toEqual([
      ["bad_owner", "tools", false],
      ["-lead", "tools", false],
      ["a-very-long-owner-name-that-is-over-39-chars", "x", false],
      ["acct", "name.git", false],
      ["acct", "has+plus", false],
      ["acct", "ok.name_-1", true],
    ]);
  });
});

const ACCOUNT = "acct-id";
const RUN_REPO = "repo-p";

function context(overrides: Partial<ResolutionContext> = {}): ResolutionContext {
  return {
    accountId: ACCOUNT,
    accountHandle: "Acct",
    runOwnerId: ACCOUNT,
    runRepoId: RUN_REPO,
    fork: false,
    forgeActions: true,
    deliveryStopped: false,
    runnerDedicated: false,
    ...overrides,
  };
}

const pair = (owner: string, name: string, bindable = true): ActionPair => ({
  owner,
  name,
  refs: ["v1"],
  bindable,
});

function repository(overrides: Partial<BoundRepository> = {}): BoundRepository {
  return {
    state: "active",
    ownerId: ACCOUNT,
    ownerHandle: "Acct",
    ownerType: "org",
    name: "Tools",
    actionsAccess: "organization",
    transferring: false,
    lastTransfer: null,
    ...overrides,
  };
}

const boundTo = (repoId: string, repo?: BoundRepository): ActionBinding => ({
  kind: "repo",
  repoId,
  repository: repo ?? repository(),
});

describe("pricedPairs", () => {
  const pair = (refs: string[], bindable = true): ActionPair => ({
    owner: "acme",
    name: "tools",
    refs,
    bindable,
  });

  it("keeps a pair bindable only when every ref it names was priced", () => {
    const priced = new Set(["acme/tools@v1", "acme/tools@v2"]);
    expect(pricedPairs([pair(["v1", "v2"])], priced)).toEqual([pair(["v1", "v2"])]);
    expect(pricedPairs([pair(["v1", "v3"])], priced)).toEqual([pair(["v1", "v3"], false)]);
    expect(pricedPairs([pair(["v1"])], new Set())).toEqual([pair(["v1"], false)]);
    expect(pricedPairs([pair(["v1"], false)], priced)).toEqual([pair(["v1"], false)]);
  });
});

describe("isBindingCandidate", () => {
  it("takes a bindable pair under the account's own handle, ignoring case", () => {
    expect(isBindingCandidate(pair("acct", "tools"), context())).toBe(true);
  });

  it.each([
    ["another owner", pair("other", "tools"), context()],
    ["an impossible name", pair("acct", "x.git", false), context()],
    ["the setting off", pair("acct", "tools"), context({ forgeActions: false })],
    ["a fork run", pair("acct", "tools"), context({ fork: true })],
    ["a run of another owner", pair("acct", "tools"), context({ runOwnerId: "old-owner" })],
  ])("refuses %s", (_, p, ctx) => {
    expect(isBindingCandidate(p, ctx)).toBe(false);
  });

  it("filters a job's pairs", () => {
    const pairs = [pair("acct", "a"), pair("other", "b"), pair("ACCT", "c")];
    expect(bindingCandidates(pairs, context()).map((p) => p.name)).toEqual(["a", "c"]);
  });
});

describe("decideAction", () => {
  const tools = pair("acct", "tools");

  it("sends an unbound non-candidate to github.com", () => {
    expect(decideAction(pair("other", "x"), { kind: "none" }, context())).toEqual({
      kind: "github",
    });
    expect(decideAction(tools, { kind: "none" }, context({ forgeActions: false }))).toEqual({
      kind: "github",
    });
    expect(decideAction(tools, { kind: "none" }, context({ fork: true }))).toEqual({
      kind: "github",
    });
  });

  it("fails a candidate the batch left unbound, never github.com", () => {
    expect(decideAction(tools, { kind: "none" }, context())).toEqual({
      kind: "unavailable",
      reason: "not_bound",
    });
  });

  it("tells a candidate left unbound while its repository is moved or deleted from one over the limit", () => {
    expect(decideAction(tools, { kind: "none", repositoryChanging: true }, context())).toEqual({
      kind: "unavailable",
      reason: "repository_changing",
    });
    expect(decideAction(tools, { kind: "none", repositoryChanging: false }, context())).toEqual({
      kind: "unavailable",
      reason: "not_bound",
    });
    expect(
      decideAction(tools, { kind: "none", repositoryChanging: true }, context({ fork: true })),
    ).toEqual({ kind: "github" });
  });

  it("keeps a github.com binding whatever exists here", () => {
    for (const ctx of [context(), context({ fork: true }), context({ runOwnerId: "x" })]) {
      expect(decideAction(tools, { kind: "github" }, ctx)).toEqual({ kind: "github" });
    }
  });

  it("resolves a shared repository of the account locally", () => {
    expect(decideAction(tools, boundTo("repo-r"), context())).toEqual({
      kind: "local",
      repoId: "repo-r",
      ownerId: ACCOUNT,
      lastTransfer: null,
      owner: "Acct",
      name: "Tools",
    });
  });

  it("carries the bound repository's last transfer", () => {
    const outcome = decideAction(
      tools,
      boundTo("repo-r", repository({ lastTransfer: "t-1" })),
      context(),
    );
    expect(outcome).toMatchObject({ kind: "local", lastTransfer: "t-1" });
  });

  it("matches a user's repository shared with the user", () => {
    const repo = repository({ ownerType: "user", actionsAccess: "user" });
    expect(decideAction(tools, boundTo("repo-r", repo), context()).kind).toBe("local");
  });

  it.each<[string, Partial<BoundRepository> | undefined]>([
    ["deleted", { state: "deleted" }],
    ["being deleted", { state: "deleting" }],
    ["gone from the directory", undefined],
    ["moved to another account", { ownerId: "other-acct", ownerHandle: "Other" }],
    ["renamed", { name: "Tools2" }],
    ["at another owner's handle", { ownerHandle: "Renamed" }],
    ["unshared", { actionsAccess: "none" }],
    ["shared at a level its owner cannot use", { actionsAccess: "user" }],
    ["being transferred", { transferring: true }],
  ])("fails closed when the bound repository is %s", (_, overrides) => {
    const binding: ActionBinding =
      overrides === undefined
        ? { kind: "repo", repoId: "repo-r" }
        : boundTo("repo-r", repository(overrides));
    expect(decideAction(tools, binding, context())).toEqual({
      kind: "unavailable",
      reason: "binding_changed",
    });
  });

  it("serves the run's own repository unshared only to a runner dedicated to it", () => {
    const own = boundTo(RUN_REPO, repository({ actionsAccess: "none" }));
    expect(decideAction(tools, own, context())).toEqual({ kind: "wait" });
    expect(decideAction(tools, own, context({ runnerDedicated: true }))).toMatchObject({
      kind: "local",
      repoId: RUN_REPO,
    });
  });

  it("fails a pair bound to a repository when the runner's origin is not known, before its scope", () => {
    const own = boundTo(RUN_REPO, repository({ actionsAccess: "none" }));
    for (const binding of [own, boundTo(RUN_REPO)])
      expect(decideAction(tools, binding, context({ originUnknown: true }))).toEqual({
        kind: "unavailable",
        reason: "no_origin",
      });
    expect(
      decideAction(pair("other", "x"), { kind: "github" }, context({ originUnknown: true })),
    ).toEqual({ kind: "github" });
  });

  it("serves the run's own repository shared to any account runner", () => {
    expect(decideAction(tools, boundTo(RUN_REPO), context()).kind).toBe("local");
  });

  it("never resolves locally for a fork run or a run of a former owner", () => {
    expect(decideAction(tools, boundTo("repo-r"), context({ fork: true }))).toEqual({
      kind: "unavailable",
      reason: "fork_run",
    });
    expect(decideAction(tools, boundTo("repo-r"), context({ runOwnerId: "old" }))).toEqual({
      kind: "unavailable",
      reason: "owner_changed",
    });
  });

  it("pauses local delivery without touching github.com bindings", () => {
    const stopped = context({ deliveryStopped: true });
    expect(decideAction(tools, boundTo("repo-r"), stopped)).toEqual({
      kind: "unavailable",
      reason: "paused",
    });
    expect(decideAction(tools, { kind: "github" }, stopped)).toEqual({ kind: "github" });
  });

  it("honours an existing local binding with the setting off", () => {
    expect(decideAction(tools, boundTo("repo-r"), context({ forgeActions: false })).kind).toBe(
      "local",
    );
  });

  it("fails closed on a binding a consumer brought from its former account", () => {
    const old = boundTo("repo-r", repository({ ownerId: "old-acct", ownerHandle: "Old" }));
    expect(decideAction(pair("old", "tools"), old, context())).toEqual({
      kind: "unavailable",
      reason: "binding_changed",
    });
  });
});
