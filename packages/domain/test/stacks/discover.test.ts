import { describe, expect, it } from "vitest";
import {
  discoverStacks as discoverWith,
  MAX_STACK_SIZE,
  resolveStackForPull,
  type StackPull,
} from "../../src/stacks/discover.js";
import { present } from "./fixtures.js";

const sha = (n: number) => n.toString(16).padStart(40, "0");

function pull(number: number, baseRef: string, headRef: string, over: Partial<StackPull> = {}) {
  return {
    number,
    state: "open",
    draft: false,
    baseRef,
    headRef,
    headRepoId: null,
    headSha: sha(number),
    headRefDeleted: false,
    ...over,
  } satisfies StackPull;
}

const liveBranches = (pulls: readonly StackPull[]) => [
  "main",
  "dev",
  ...pulls.filter((p) => !p.headRefDeleted).map((p) => p.headRef),
];

const discoverStacks = (pulls: readonly StackPull[]) => discoverWith(pulls, liveBranches(pulls));

const layer = (p: StackPull) => ({
  number: p.number,
  baseRef: p.baseRef,
  headRef: p.headRef,
  headSha: p.headSha,
  draft: p.draft,
});

describe("discoverStacks", () => {
  it("finds a linear stack, bottom first, whatever the input order", () => {
    const a = pull(3, "main", "a");
    const b = pull(1, "a", "b", { draft: true });
    const c = pull(7, "b", "c");
    const found = discoverStacks([c, a, b]);
    expect(found).toStrictEqual({
      stacks: [{ trunk: "main", layers: [layer(a), layer(b), layer(c)] }],
      rejected: [],
    });
  });

  it("leaves pull requests on the trunk alone: several targeting one branch is not fan-out", () => {
    expect(
      discoverStacks([pull(1, "main", "x"), pull(2, "main", "y"), pull(3, "main", "z")]),
    ).toStrictEqual({ stacks: [], rejected: [] });
  });

  it("links only through open pull requests", () => {
    const found = discoverStacks([
      pull(1, "main", "a", { state: "closed" }),
      pull(2, "a", "b"),
      pull(3, "main", "c", { state: "merged" }),
      pull(4, "c", "d"),
    ]);
    expect(found).toStrictEqual({ stacks: [], rejected: [] });
  });

  it("orders several stacks by their bottom layer", () => {
    const found = discoverStacks([
      pull(5, "main", "p"),
      pull(6, "p", "q"),
      pull(2, "main", "r"),
      pull(9, "r", "s"),
    ]);
    expect(found.stacks.map((s) => s.layers.map((l) => l.number))).toStrictEqual([
      [2, 9],
      [5, 6],
    ]);
  });

  it("rejects a cycle", () => {
    const found = discoverStacks([pull(1, "b", "a"), pull(2, "a", "b"), pull(3, "a", "c")]);
    expect(found.stacks).toStrictEqual([]);
    expect(found.rejected).toStrictEqual([
      {
        pulls: [1, 2, 3],
        diagnostics: [
          { kind: "cycle", pulls: [1, 2] },
          { kind: "fan_out", pull: 1, children: [2, 3] },
        ],
      },
    ]);
  });

  it("rejects a pull request based on its own head branch as a cycle", () => {
    expect(discoverStacks([pull(4, "a", "a")]).rejected).toStrictEqual([
      { pulls: [4], diagnostics: [{ kind: "cycle", pulls: [4] }] },
    ]);
  });

  it("rejects fan-out: two open children of one layer", () => {
    const found = discoverStacks([pull(1, "main", "a"), pull(2, "a", "b"), pull(3, "a", "c")]);
    expect(found).toStrictEqual({
      stacks: [],
      rejected: [
        { pulls: [1, 2, 3], diagnostics: [{ kind: "fan_out", pull: 1, children: [2, 3] }] },
      ],
    });
  });

  it("rejects a fork pull request on a layer, and never links through a fork's head branch", () => {
    const found = discoverStacks([
      pull(1, "main", "a"),
      pull(2, "a", "b"),
      pull(3, "b", "x", { headRepoId: "repo_fork" }),
      pull(4, "main", "a2", { headRepoId: "repo_fork" }),
      pull(5, "a2", "c"),
    ]);
    expect(found).toStrictEqual({
      stacks: [],
      rejected: [{ pulls: [1, 2, 3], diagnostics: [{ kind: "fork_layer", pull: 3, parent: 2 }] }],
    });
  });

  it("rejects two open pull requests from one head branch with children", () => {
    const found = discoverStacks([pull(1, "main", "a"), pull(2, "dev", "a"), pull(3, "a", "b")]);
    expect(found.rejected).toStrictEqual([
      {
        pulls: [1, 2, 3],
        diagnostics: [{ kind: "duplicate_head", headRef: "a", pulls: [1, 2] }],
      },
    ]);
  });

  it("ignores two pull requests from one head branch when nothing is based on it", () => {
    expect(discoverStacks([pull(1, "main", "a"), pull(2, "dev", "a")])).toStrictEqual({
      stacks: [],
      rejected: [],
    });
  });

  it("rejects a layer whose parent's head branch was deleted", () => {
    const found = discoverStacks([
      pull(1, "main", "a", { headRefDeleted: true }),
      pull(2, "a", "b"),
      pull(3, "main", "c", { state: "merged", headRefDeleted: true }),
      pull(4, "c", "d"),
      pull(5, "main", "e", { state: "closed", headRefDeleted: true }),
      pull(6, "e", "f"),
    ]);
    expect(found).toStrictEqual({
      stacks: [],
      rejected: [
        {
          pulls: [1, 2],
          diagnostics: [{ kind: "broken_link", pull: 2, parent: 1, reason: "parent_head_deleted" }],
        },
        {
          pulls: [4],
          diagnostics: [{ kind: "broken_link", pull: 4, parent: 3, reason: "parent_merged" }],
        },
        {
          pulls: [6],
          diagnostics: [{ kind: "broken_link", pull: 6, parent: 5, reason: "parent_closed" }],
        },
      ],
    });
  });

  it("names the latest pull request from a deleted head branch as the broken parent", () => {
    const found = discoverStacks([
      pull(1, "main", "a", { state: "closed", headRefDeleted: true }),
      pull(8, "main", "a", { state: "merged", headRefDeleted: true }),
      pull(9, "a", "b"),
    ]);
    expect(found.rejected).toStrictEqual([
      {
        pulls: [9],
        diagnostics: [{ kind: "broken_link", pull: 9, parent: 8, reason: "parent_merged" }],
      },
    ]);
  });

  it(`accepts ${MAX_STACK_SIZE} layers and rejects one more, never truncating`, () => {
    const chain = (n: number) =>
      Array.from({ length: n }, (_, i) => pull(i + 1, i === 0 ? "main" : `l${i}`, `l${i + 1}`));
    const ok = discoverStacks(chain(MAX_STACK_SIZE));
    expect(ok.stacks[0]?.layers).toHaveLength(MAX_STACK_SIZE);
    const tooLarge = discoverStacks(chain(MAX_STACK_SIZE + 1));
    expect(tooLarge.stacks).toStrictEqual([]);
    expect(tooLarge.rejected[0]?.diagnostics).toStrictEqual([
      { kind: "too_large", size: MAX_STACK_SIZE + 1, max: MAX_STACK_SIZE },
    ]);
    expect(tooLarge.rejected[0]?.pulls).toHaveLength(MAX_STACK_SIZE + 1);
  });

  it("orders stacks by their bottom layer, not their lowest number", () => {
    const found = discoverStacks([
      pull(5, "main", "p"),
      pull(1, "p", "q"),
      pull(2, "main", "r"),
      pull(6, "r", "s"),
    ]);
    expect(found.stacks.map((s) => s.layers.map((l) => l.number))).toStrictEqual([
      [2, 6],
      [5, 1],
    ]);
  });

  it("judges a merged parent's branch by the branches that exist, not its row", () => {
    const pulls = [pull(1, "main", "a", { state: "merged" }), pull(2, "a", "b"), pull(3, "b", "c")];
    expect(discoverWith(pulls, ["main", "b", "c"]).rejected).toStrictEqual([
      {
        pulls: [2, 3],
        diagnostics: [{ kind: "broken_link", pull: 2, parent: 1, reason: "parent_merged" }],
      },
    ]);
    const recreated = [
      pull(1, "main", "a", { state: "merged", headRefDeleted: true }),
      pull(2, "a", "b"),
      pull(3, "b", "c"),
    ];
    expect(discoverWith(recreated, ["main", "a", "b", "c"])).toStrictEqual({
      stacks: [
        { trunk: "a", layers: [layer(present(recreated[1])), layer(present(recreated[2]))] },
      ],
      rejected: [],
    });
  });

  it("rejects an open parent whose head branch is missing", () => {
    expect(
      discoverWith([pull(1, "main", "a"), pull(2, "a", "b")], ["main", "b"]).rejected,
    ).toStrictEqual([
      {
        pulls: [1, 2],
        diagnostics: [{ kind: "broken_link", pull: 2, parent: 1, reason: "parent_head_deleted" }],
      },
    ]);
  });

  it("rejects a layer on a missing head branch shared by two open pull requests", () => {
    const shared = [pull(1, "main", "a"), pull(2, "dev", "a"), pull(3, "a", "b")];
    expect(discoverWith(shared, ["main", "dev", "b"]).rejected).toStrictEqual([
      {
        pulls: [1, 2, 3],
        diagnostics: [
          { kind: "duplicate_head", headRef: "a", pulls: [1, 2] },
          { kind: "broken_link", pull: 3, parent: 1, reason: "parent_head_deleted" },
        ],
      },
    ]);
    const second = [
      pull(1, "main", "a"),
      pull(2, "dev", "a", { headRefDeleted: true }),
      pull(3, "a", "b"),
    ];
    expect(discoverWith(second, ["main", "dev", "a", "b"]).rejected).toStrictEqual([
      {
        pulls: [1, 2, 3],
        diagnostics: [
          { kind: "duplicate_head", headRef: "a", pulls: [1, 2] },
          { kind: "broken_link", pull: 3, parent: 2, reason: "parent_head_deleted" },
        ],
      },
    ]);
  });

  it("names duplicate heads a fork pull request targets", () => {
    const found = discoverStacks([
      pull(1, "main", "a"),
      pull(2, "dev", "a"),
      pull(3, "a", "x", { headRepoId: "repo_fork" }),
    ]);
    expect(found.rejected).toStrictEqual([
      {
        pulls: [1, 2, 3],
        diagnostics: [
          { kind: "duplicate_head", headRef: "a", pulls: [1, 2] },
          { kind: "fork_layer", pull: 3, parent: 1 },
        ],
      },
    ]);
  });

  it("reports many pull requests from one head branch and their children in linear size", () => {
    const n = 300;
    const pulls = [
      ...Array.from({ length: n }, (_, i) => pull(i + 1, `base-${i}`, "shared")),
      ...Array.from({ length: n }, (_, i) => pull(n + i + 1, "shared", `child-${i}`)),
    ];
    const [rejected] = discoverStacks(pulls).rejected;
    expect(rejected?.pulls).toHaveLength(2 * n);
    const entries = rejected?.diagnostics.reduce(
      (sum, d) => sum + ("pulls" in d ? d.pulls.length : "children" in d ? d.children.length : 1),
      0,
    );
    expect(entries).toBeLessThanOrEqual(2 * n + 1);
    expect(rejected?.diagnostics.map((d) => d.kind)).toStrictEqual([
      "duplicate_head",
      "fan_out",
      "too_large",
    ]);
  });

  it("reports each of many independent cycles with its own members", () => {
    const n = 400;
    const pulls = Array.from({ length: n }, (_, i) => [
      pull(2 * i + 1, `y${i}`, `x${i}`),
      pull(2 * i + 2, `x${i}`, `y${i}`),
    ]).flat();
    const { stacks, rejected } = discoverStacks(pulls);
    expect(stacks).toStrictEqual([]);
    expect(rejected).toStrictEqual(
      Array.from({ length: n }, (_, i) => ({
        pulls: [2 * i + 1, 2 * i + 2],
        diagnostics: [{ kind: "cycle", pulls: [2 * i + 1, 2 * i + 2] }],
      })),
    );
  });

  it("checks a fork pull request's parent branch as a local one's", () => {
    const fork = { headRepoId: "repo_fork" };
    expect(
      resolveStackForPull(
        [pull(1, "main", "a", { state: "merged" }), pull(2, "a", "x", fork)],
        ["main"],
        2,
      ),
    ).toStrictEqual({
      kind: "rejected",
      rejected: {
        pulls: [2],
        diagnostics: [{ kind: "broken_link", pull: 2, parent: 1, reason: "parent_merged" }],
      },
    });
    expect(
      discoverWith([pull(1, "main", "a"), pull(2, "a", "x", fork)], ["main"]).rejected,
    ).toStrictEqual([
      {
        pulls: [1, 2],
        diagnostics: [
          { kind: "fork_layer", pull: 2, parent: 1 },
          { kind: "broken_link", pull: 2, parent: 1, reason: "parent_head_deleted" },
        ],
      },
    ]);
  });

  it("refuses an input naming one pull request twice", () => {
    expect(() => discoverStacks([pull(1, "main", "a"), pull(1, "a", "b")])).toThrow(RangeError);
  });
});

describe("resolveStackForPull", () => {
  const pulls = [
    pull(1, "main", "a"),
    pull(2, "a", "b"),
    pull(3, "main", "solo"),
    pull(4, "main", "old", { state: "merged" }),
    pull(5, "main", "f"),
    pull(6, "f", "g"),
    pull(7, "f", "h"),
  ];

  it("finds the stack and the layer's position in it", () => {
    expect(resolveStackForPull(pulls, liveBranches(pulls), 2)).toStrictEqual({
      kind: "stack",
      stack: { trunk: "main", layers: [layer(present(pulls[0])), layer(present(pulls[1]))] },
      position: 1,
    });
  });

  it("tells a standalone, a closed or merged and an unknown pull request apart", () => {
    expect(resolveStackForPull(pulls, liveBranches(pulls), 3)).toStrictEqual({
      kind: "standalone",
    });
    expect(resolveStackForPull(pulls, liveBranches(pulls), 4)).toStrictEqual({ kind: "not_open" });
    expect(resolveStackForPull(pulls, liveBranches(pulls), 99)).toStrictEqual({
      kind: "not_found",
    });
  });

  it("returns the diagnostics of a rejected stack the pull request is in", () => {
    expect(resolveStackForPull(pulls, liveBranches(pulls), 7)).toStrictEqual({
      kind: "rejected",
      rejected: { pulls: [5, 6, 7], diagnostics: [{ kind: "fan_out", pull: 5, children: [6, 7] }] },
    });
  });
});
