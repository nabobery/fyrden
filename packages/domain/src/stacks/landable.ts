import {
  MAX_STACK_SIZE,
  type RejectedStack,
  resolveStackForPull,
  type StackLayer,
  type StackPull,
} from "./discover.js";

export type LandableStack =
  | {
      readonly kind: "stack";
      /** The branch the land merges into: below every merged layer. */
      readonly trunk: string;
      /** Merged layers the open ones still sit on, bottom first. */
      readonly merged: readonly StackPull[];
      /** The open layers, bottom first. */
      readonly layers: readonly StackLayer[];
      /** The index in `layers` of the pull request asked for. */
      readonly position: number;
    }
  | { readonly kind: "rejected"; readonly rejected: RejectedStack }
  | { readonly kind: "fork" }
  | { readonly kind: "too_large"; readonly size: number }
  | { readonly kind: "not_open" }
  | { readonly kind: "not_found" };

/**
 * The stack pull request `number` is in, ready to land: its open layers, or
 * the pull request alone. A bottom layer based on the head branch of a
 * merged same-repository pull request, a branch still at the head it was
 * merged at, sits on that merged layer: the trunk is that pull request's
 * base, walked down the same way. `branchTips` are the repository's
 * branches now (without `refs/heads/`) and their tips.
 */
export function resolveLandableStack(
  pulls: readonly StackPull[],
  branchTips: ReadonlyMap<string, string>,
  number: number,
): LandableStack {
  const resolved = resolveStackForPull(pulls, [...branchTips.keys()], number);
  let layers: readonly StackLayer[];
  let position = 0;
  switch (resolved.kind) {
    case "stack":
      layers = resolved.stack.layers;
      position = resolved.position;
      break;
    case "standalone": {
      const pull = pulls.find((p) => p.number === number) as StackPull;
      if (pull.headRepoId !== null) return { kind: "fork" };
      layers = [
        {
          number: pull.number,
          baseRef: pull.baseRef,
          headRef: pull.headRef,
          headSha: pull.headSha,
          draft: pull.draft,
        },
      ];
      break;
    }
    default:
      return resolved;
  }

  const mergedByHead = new Map<string, StackPull>();
  for (const p of [...pulls].sort((a, b) => a.number - b.number))
    if (p.state === "merged" && p.headRepoId === null) mergedByHead.set(p.headRef, p);
  const merged: StackPull[] = [];
  let trunk = layers[0]?.baseRef ?? "";
  const seen = new Set([trunk]);
  for (;;) {
    const below = mergedByHead.get(trunk);
    if (below === undefined || branchTips.get(trunk) !== below.headSha || seen.has(below.baseRef))
      break;
    merged.unshift(below);
    if (merged.length + layers.length > MAX_STACK_SIZE)
      return { kind: "too_large", size: merged.length + layers.length };
    trunk = below.baseRef;
    seen.add(trunk);
  }
  return { kind: "stack", trunk, merged, layers, position };
}
