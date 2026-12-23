import { describe, expect, it } from "vitest";
import { MAX_STACK_SIZE, type StackPull } from "../../src/stacks/discover.js";
import { resolveLandableStack } from "../../src/stacks/landable.js";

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

/** Every pull request's head branch at its head, with `main` and `dev`, unless `moved` says otherwise. */
function tips(pulls: readonly StackPull[], moved: Record<string, string> = {}) {
  const at = new Map<string, string>([
    ["main", sha(0xa000)],
    ["dev", sha(0xb000)],
  ]);
  for (const p of pulls) if (!p.headRefDeleted) at.set(p.headRef, p.headSha);
  for (const [ref, tip] of Object.entries(moved)) at.set(ref, tip);
  return at;
}

const resolve = (pulls: readonly StackPull[], number: number, moved?: Record<string, string>) =>
  resolveLandableStack(pulls, tips(pulls, moved), number);

const numbers = (layers: readonly { readonly number: number }[]) => layers.map((l) => l.number);

describe("resolveLandableStack", () => {
  it("lands an open stack on its trunk, with nothing merged below", () => {
    const pulls = [pull(1, "main", "a"), pull(2, "a", "b"), pull(3, "b", "c")];
    const found = resolve(pulls, 2);
    if (found.kind !== "stack") throw new Error(found.kind);
    expect(found.trunk).toBe("main");
    expect(found.merged).toStrictEqual([]);
    expect(numbers(found.layers)).toStrictEqual([1, 2, 3]);
    expect(found.position).toBe(1);
  });

  it("lands one open pull request on its trunk as a stack of one", () => {
    const found = resolve([pull(4, "main", "x")], 4);
    if (found.kind !== "stack") throw new Error(found.kind);
    expect(found.trunk).toBe("main");
    expect(numbers(found.layers)).toStrictEqual([4]);
  });

  it("finds the trunk below a merged layer whose branch is still at its merged head", () => {
    const pulls = [pull(1, "main", "a", { state: "merged" }), pull(2, "a", "b"), pull(3, "b", "c")];
    const found = resolve(pulls, 3);
    if (found.kind !== "stack") throw new Error(found.kind);
    expect(found.trunk).toBe("main");
    expect(numbers(found.merged)).toStrictEqual([1]);
    expect(found.merged[0]?.headSha).toBe(sha(1));
    expect(numbers(found.layers)).toStrictEqual([2, 3]);
    expect(found.position).toBe(1);
  });

  it("walks down several merged layers, bottom first", () => {
    const pulls = [
      pull(1, "main", "a", { state: "merged" }),
      pull(2, "a", "b", { state: "merged" }),
      pull(3, "b", "c"),
    ];
    const found = resolve(pulls, 3);
    if (found.kind !== "stack") throw new Error(found.kind);
    expect(found.trunk).toBe("main");
    expect(numbers(found.merged)).toStrictEqual([1, 2]);
    expect(numbers(found.layers)).toStrictEqual([3]);
  });

  it("takes the latest merged pull request of a head branch", () => {
    const pulls = [
      pull(1, "dev", "a", { state: "merged", headSha: sha(0x51) }),
      pull(5, "main", "a", { state: "merged" }),
      pull(6, "a", "b"),
    ];
    const found = resolve(pulls, 6);
    if (found.kind !== "stack") throw new Error(found.kind);
    expect(found.trunk).toBe("main");
    expect(numbers(found.merged)).toStrictEqual([5]);
  });

  it("keeps a merged layer's branch as the trunk once it moved past its merged head", () => {
    const pulls = [pull(1, "release", "main", { state: "merged" }), pull(2, "main", "x")];
    const found = resolve(pulls, 2, { main: sha(0xa001) });
    if (found.kind !== "stack") throw new Error(found.kind);
    expect(found.trunk).toBe("main");
    expect(found.merged).toStrictEqual([]);
  });

  it("never walks below a closed pull request, a fork's or a deleted branch", () => {
    const closed = [pull(1, "main", "a", { state: "closed" }), pull(2, "a", "b")];
    const fork = [
      pull(1, "main", "a", { state: "merged", headRepoId: "repo_fork" }),
      pull(2, "a", "b"),
    ];
    for (const pulls of [closed, fork]) {
      const found = resolve(pulls, 2);
      if (found.kind !== "stack") throw new Error(found.kind);
      expect(found.trunk).toBe("a");
      expect(found.merged).toStrictEqual([]);
    }
    const gone = [
      pull(1, "main", "a", { state: "merged", headRefDeleted: true }),
      pull(2, "a", "b"),
    ];
    expect(resolve(gone, 2).kind).toBe("rejected");
  });

  it("stops at a cycle of merged pull requests", () => {
    const pulls = [
      pull(1, "b", "a", { state: "merged" }),
      pull(2, "a", "b", { state: "merged" }),
      pull(3, "a", "c"),
    ];
    const found = resolve(pulls, 3);
    if (found.kind !== "stack") throw new Error(found.kind);
    expect(numbers(found.merged)).toStrictEqual([1]);
    expect(found.trunk).toBe("b");
  });

  it("refuses a fork pull request alone, and passes refusals through", () => {
    expect(resolve([pull(1, "main", "x", { headRepoId: "repo_fork" })], 1).kind).toBe("fork");
    expect(resolve([pull(1, "main", "a"), pull(2, "a", "b"), pull(3, "a", "c")], 2).kind).toBe(
      "rejected",
    );
    expect(resolve([pull(1, "main", "a", { state: "merged" })], 1).kind).toBe("not_open");
    expect(resolve([], 1).kind).toBe("not_found");
  });

  it("refuses more layers, merged ones included, than one land may take", () => {
    const pulls: StackPull[] = [];
    for (let n = 1; n <= MAX_STACK_SIZE; n++)
      pulls.push(pull(n, n === 1 ? "main" : `l${n - 1}`, `l${n}`, { state: "merged" }));
    pulls.push(pull(MAX_STACK_SIZE + 1, `l${MAX_STACK_SIZE}`, "top"));
    expect(resolve(pulls, MAX_STACK_SIZE + 1).kind).toBe("too_large");
    expect(resolve(pulls.slice(1), MAX_STACK_SIZE + 1).kind).toBe("stack");
  });
});
