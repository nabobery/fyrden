import type {
  StackLandAction,
  StackLandEvent,
  StackLandRequest,
  StackLandRequestLayer,
} from "../../src/stacks/land.js";

export const sha = (n: number) => n.toString(16).padStart(40, "0");
export const rebasedSha = (n: number) => (n + 0x1000).toString(16).padStart(40, "0");

export function requestLayer(
  number: number,
  over: Partial<StackLandRequestLayer> = {},
): StackLandRequestLayer {
  return {
    number,
    state: "open",
    draft: false,
    mergeability: "clean",
    gates: "met",
    headSha: sha(number),
    ...over,
  };
}

export function request(
  numbers: readonly number[],
  over: Partial<StackLandRequest> = {},
): StackLandRequest {
  return {
    trunk: "main",
    layers: numbers.map((n) => requestLayer(n)),
    upToPull: null,
    stopOnLayer: null,
    dryRun: false,
    ...over,
  };
}

export function present<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("expected a value");
  return value;
}

export function succeed(pending: StackLandAction | null, trunk = "main"): StackLandEvent {
  const action = present(pending);
  const issued = { revision: action.revision, number: action.number };
  switch (action.type) {
    case "verify_head":
      return {
        ...issued,
        type: "head_observed",
        state: "open",
        draft: false,
        mergeability: "clean",
        gates: "met",
        headSha: action.expectedHeadSha,
        baseRef: trunk,
      };
    case "merge_layer":
      return {
        ...issued,
        type: "layer_merged",
        mergeCommitSha: sha(action.number + 0x2000),
      };
    case "retarget_next":
      return { ...issued, type: "retargeted" };
    case "rebase_next":
      return { ...issued, type: "rebased", headSha: rebasedSha(action.number) };
    case "await_checks":
      return {
        ...issued,
        type: "checks_settled",
        headSha: action.headSha,
        outcome: "passed",
      };
  }
}
