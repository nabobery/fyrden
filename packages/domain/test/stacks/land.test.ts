import { describe, expect, it } from "vitest";
import { MAX_STACK_SIZE } from "../../src/stacks/discover.js";
import {
  advanceStackLand,
  nextStackLandAction,
  planStackLand,
  resumeStackLand,
  type StackLandAction,
  type StackLandEvent,
  type StackLandState,
  StackLandStateSchema,
} from "../../src/stacks/land.js";
import { present, rebasedSha, request, requestLayer, sha, succeed } from "./fixtures.js";

function started(...args: Parameters<typeof request>) {
  const planned = planStackLand(request(...args));
  if (!planned.ok || planned.dryRun) throw new Error(`not planned: ${JSON.stringify(planned)}`);
  return { state: planned.state, action: planned.action };
}

function step(state: StackLandState, event: StackLandEvent) {
  const next = advanceStackLand(state, event);
  if (!next.ok) throw new Error(`refused: ${next.refusal}`);
  return next;
}

function runToEnd(state: StackLandState, action: StackLandAction | null) {
  const actions: StackLandAction[] = [];
  let current = { state, action };
  while (current.action !== null) {
    actions.push(current.action);
    current = step(current.state, succeed(current.action));
  }
  return { state: current.state, actions };
}

const reissued = (
  action: StackLandAction | null,
  at: { readonly ok: boolean; readonly state?: StackLandState },
) => (action === null ? null : { ...action, revision: at.state?.revision ?? -1 });

const roundTrip = (state: StackLandState) =>
  StackLandStateSchema.parse(JSON.parse(JSON.stringify(state)));

describe("planStackLand", () => {
  it.each([
    ["empty", request([])],
    ["too_large", request(Array.from({ length: MAX_STACK_SIZE + 1 }, (_, i) => i + 1))],
    ["duplicate_layer", request([1, 2, 1])],
    [
      "merged_above_unmerged",
      { ...request([]), layers: [requestLayer(1), requestLayer(2, { state: "merged" })] },
    ],
    ["nothing_to_land", { ...request([]), layers: [requestLayer(1, { state: "merged" })] }],
    [
      "nothing_to_land",
      {
        ...request([]),
        layers: [requestLayer(1, { state: "merged" }), requestLayer(2)],
        upToPull: 1,
      },
    ],
    ["pull_not_in_stack", request([1, 2], { upToPull: 9 })],
    ["pull_not_in_stack", request([1, 2], { stopOnLayer: 9 })],
    ["stop_on_layer_not_merged", request([1, 2, 3], { upToPull: 2, stopOnLayer: 3 })],
  ] as const)("refuses %s", (refusal, input) => {
    expect(planStackLand(input)).toStrictEqual({ ok: false, refusal });
  });

  it("plans the open layers above merged ones from the last merged one, up to the top", () => {
    const planned = planStackLand({
      ...request([]),
      layers: [
        requestLayer(1, { state: "merged" }),
        requestLayer(2, { state: "merged" }),
        requestLayer(3),
        requestLayer(4),
      ],
    });
    expect(planned.ok && planned.plan).toStrictEqual({
      trunk: "main",
      layers: [
        { number: 2, expectedHeadSha: sha(2), upstreamSha: sha(1) },
        { number: 3, expectedHeadSha: sha(3), upstreamSha: sha(2) },
        { number: 4, expectedHeadSha: sha(4), upstreamSha: sha(3) },
      ],
      above: null,
      stopOnLayer: null,
      startsMerged: true,
    });
    expect(planned.ok && planned.preview).toStrictEqual([
      { step: "retarget_next", number: 3 },
      { step: "rebase_next", number: 3 },
      { step: "await_checks", number: 3 },
      { step: "verify_head", number: 3 },
      { step: "merge_layer", number: 3 },
      { step: "retarget_next", number: 4 },
      { step: "rebase_next", number: 4 },
      { step: "await_checks", number: 4 },
      { step: "verify_head", number: 4 },
      { step: "merge_layer", number: 4 },
    ]);
  });

  it("stops at up_to_pull, still retargeting and rebasing the layer above", () => {
    const planned = planStackLand(request([1, 2, 3], { upToPull: 1 }));
    expect(planned.ok && planned.plan.above).toStrictEqual({
      number: 2,
      expectedHeadSha: sha(2),
      upstreamSha: sha(1),
    });
    expect(planned.ok && planned.preview).toStrictEqual([
      { step: "verify_head", number: 1 },
      { step: "merge_layer", number: 1 },
      { step: "retarget_next", number: 2 },
      { step: "rebase_next", number: 2 },
    ]);
  });

  it("dry-runs: the same plan and preview, no state and nothing to execute", () => {
    const live = planStackLand(request([1, 2, 3]));
    const dry = planStackLand(request([1, 2, 3], { dryRun: true }));
    expect(dry.ok && dry.dryRun).toBe(true);
    if (!dry.ok || !live.ok) throw new Error("not planned");
    expect(dry.state).toBeNull();
    expect(dry.action).toBeNull();
    expect(dry.plan).toStrictEqual(live.plan);
    expect(dry.preview).toStrictEqual(live.preview);
  });

  it("reports the readiness it planned from, blockers included", () => {
    const planned = planStackLand({
      ...request([]),
      layers: [requestLayer(1), requestLayer(2, { gates: "pending" })],
      dryRun: true,
    });
    expect(planned.ok && planned.readiness.blockingLayer).toBe(2);
    expect(planned.ok && planned.readiness.landableUpTo).toBe(1);
  });

  it("starts by verifying the bottom layer", () => {
    const { state, action } = started([1, 2]);
    expect(state.status).toBe("running");
    expect(state.revision).toBe(0);
    expect(action).toStrictEqual({
      type: "verify_head",
      revision: 0,
      number: 1,
      expectedHeadSha: sha(1),
      expectedBaseRef: "main",
    });
  });
});

describe("a land above merged layers", () => {
  const above = (over: Partial<Parameters<typeof request>[1]> = {}) =>
    started([], {
      layers: [requestLayer(1, { state: "merged" }), requestLayer(2), requestLayer(3)],
      ...over,
    });

  it("first retargets and rebases the bottom open layer off the merged one, then lands it", () => {
    const { state, action } = above();
    expect(state.merged).toStrictEqual([{ number: 1, mergeCommitSha: null }]);
    expect(StackLandStateSchema.parse(JSON.parse(JSON.stringify(state)))).toStrictEqual(state);
    const run = runToEnd(state, action);
    expect(run.actions.slice(0, 4)).toStrictEqual([
      {
        type: "retarget_next",
        revision: 0,
        number: 2,
        baseRef: "main",
        expectedHeadSha: sha(2),
      },
      {
        type: "rebase_next",
        revision: 1,
        number: 2,
        onto: "main",
        expectedHeadSha: sha(2),
        upstreamSha: sha(1),
        mergedNumber: 1,
      },
      { type: "await_checks", revision: 2, number: 2, headSha: rebasedSha(2) },
      {
        type: "verify_head",
        revision: 3,
        number: 2,
        expectedHeadSha: rebasedSha(2),
        expectedBaseRef: "main",
      },
    ]);
    expect(run.actions.filter((a) => a.number === 1)).toStrictEqual([]);
    expect(run.state.status).toBe("completed");
    expect(run.state.merged.map((m) => m.number)).toStrictEqual([1, 2, 3]);
  });

  it("pauses a conflicted or refused first rebase, and resumes it", () => {
    for (const type of ["rebase_conflicted", "rebase_refused"] as const) {
      const { state, action } = above();
      const retargeted = step(state, succeed(action));
      const issued = { revision: retargeted.state.revision, number: 2 };
      const stuck = step(
        retargeted.state,
        type === "rebase_conflicted" ? { ...issued, type } : { ...issued, type, refusal: "frozen" },
      );
      expect(stuck.state.status).toBe("paused");
      expect(stuck.state.pause).toMatchObject({ reason: type, number: 2, resumeAt: "rebase_next" });
      expect(roundTrip(stuck.state)).toStrictEqual(stuck.state);
      const resumed = resumeStackLand(stuck.state, { acceptHeadSha: null });
      expect(resumed.ok && resumed.action).toMatchObject({
        type: "rebase_next",
        number: 2,
        expectedHeadSha: sha(2),
      });
    }
  });

  it("pauses a refused first retarget, and resumes it", () => {
    const { state, action } = above();
    const refused = step(state, { ...present(action), type: "retarget_refused", refusal: "x" });
    expect(refused.state.pause).toMatchObject({ reason: "retarget_refused", number: 2 });
    const resumed = resumeStackLand(refused.state, { acceptHeadSha: null });
    expect(resumed.ok && resumed.action).toMatchObject({ type: "retarget_next", number: 2 });
  });

  it("rebases and lands an accepted moved head of the bottom open layer", () => {
    const { state, action } = above();
    const retargeted = step(state, succeed(action));
    const moved = step(retargeted.state, {
      revision: retargeted.state.revision,
      number: 2,
      type: "rebase_head_moved",
      observedHeadSha: sha(0xbeef),
    });
    expect(moved.state.pause).toMatchObject({ reason: "head_drift", resumeAt: "rebase_next" });
    const resumed = resumeStackLand(moved.state, { acceptHeadSha: sha(0xbeef) });
    if (!resumed.ok) throw new Error(resumed.refusal);
    expect(resumed.action).toMatchObject({ type: "rebase_next", expectedHeadSha: sha(0xbeef) });
    expect(resumed.state.plan.layers[1]?.expectedHeadSha).toBe(sha(0xbeef));
  });

  it("keeps the merged layer below through an abort", () => {
    const { state } = above();
    const aborted = advanceStackLand(state, { type: "abort" });
    expect(aborted.ok && aborted.state.merged).toStrictEqual([{ number: 1, mergeCommitSha: null }]);
    expect(aborted.ok && roundTrip(aborted.state)).toStrictEqual(aborted.ok && aborted.state);
  });

  it("reads back no state that verifies, merges or stops on the layer merged before it", () => {
    const { state } = above({ stopOnLayer: 3 });
    const forged = (patch: Partial<StackLandState>) =>
      StackLandStateSchema.safeParse({ ...state, ...patch }).success;
    expect(forged({})).toBe(true);
    expect(forged({ step: "verify_head", merged: [] })).toBe(false);
    expect(forged({ merged: [{ number: 1, mergeCommitSha: sha(9) }] })).toBe(false);
    expect(forged({ plan: { ...state.plan, stopOnLayer: 1 } })).toBe(false);
    expect(forged({ plan: { ...state.plan, startsMerged: false } })).toBe(false);
  });
});

describe("advanceStackLand", () => {
  it("lands a stack in order, verifying each head against the rebased one", () => {
    const { state, action } = started([1, 2, 3]);
    const run = runToEnd(state, action);
    const base = { expectedBaseRef: "main" };
    expect(run.actions).toStrictEqual([
      { type: "verify_head", revision: 0, number: 1, expectedHeadSha: sha(1), ...base },
      { type: "merge_layer", revision: 1, number: 1, expectedHeadSha: sha(1), ...base },
      {
        type: "retarget_next",
        revision: 2,
        number: 2,
        baseRef: "main",
        expectedHeadSha: sha(2),
      },
      {
        type: "rebase_next",
        revision: 3,
        number: 2,
        onto: "main",
        expectedHeadSha: sha(2),
        upstreamSha: sha(1),
        mergedNumber: 1,
      },
      { type: "await_checks", revision: 4, number: 2, headSha: rebasedSha(2) },
      { type: "verify_head", revision: 5, number: 2, expectedHeadSha: rebasedSha(2), ...base },
      { type: "merge_layer", revision: 6, number: 2, expectedHeadSha: rebasedSha(2), ...base },
      {
        type: "retarget_next",
        revision: 7,
        number: 3,
        baseRef: "main",
        expectedHeadSha: sha(3),
      },
      {
        type: "rebase_next",
        revision: 8,
        number: 3,
        onto: "main",
        expectedHeadSha: sha(3),
        upstreamSha: sha(2),
        mergedNumber: 2,
      },
      { type: "await_checks", revision: 9, number: 3, headSha: rebasedSha(3) },
      { type: "verify_head", revision: 10, number: 3, expectedHeadSha: rebasedSha(3), ...base },
      { type: "merge_layer", revision: 11, number: 3, expectedHeadSha: rebasedSha(3), ...base },
    ]);
    expect(run.state.status).toBe("completed");
    expect(run.state.merged).toStrictEqual([
      { number: 1, mergeCommitSha: sha(0x2001) },
      { number: 2, mergeCommitSha: sha(0x2002) },
      { number: 3, mergeCommitSha: sha(0x2003) },
    ]);
    expect(run.state.revision).toBe(run.actions.length);
    expect(nextStackLandAction(run.state)).toBeNull();
  });

  it("completes after rebasing the layer above up_to_pull", () => {
    const { state, action } = started([1, 2, 3], { upToPull: 1 });
    const run = runToEnd(state, action);
    expect(run.actions.map((a) => [a.type, a.number])).toStrictEqual([
      ["verify_head", 1],
      ["merge_layer", 1],
      ["retarget_next", 2],
      ["rebase_next", 2],
    ]);
    expect(run.state.status).toBe("completed");
    expect(run.state.plan.above).toStrictEqual({
      number: 2,
      expectedHeadSha: rebasedSha(2),
      upstreamSha: sha(1),
    });
  });

  it("pauses on a moved head instead of merging, and resumes once the head is accepted", () => {
    const { state, action } = started([1, 2]);
    if (action?.type !== "verify_head") throw new Error("expected verify_head");
    const drifted = step(state, { ...succeed(action), headSha: sha(0xbad) } as StackLandEvent);
    expect(drifted.action).toBeNull();
    expect(drifted.state.status).toBe("paused");
    expect(drifted.state.pause).toStrictEqual({
      reason: "head_drift",
      number: 1,
      resumeAt: "verify_head",
      expectedHeadSha: sha(1),
      observedHeadSha: sha(0xbad),
    });

    const again = resumeStackLand(drifted.state, { acceptHeadSha: null });
    expect(again.ok && again.action).toStrictEqual(reissued(action, again));
    expect(again.ok && again.state.plan.layers[0]?.expectedHeadSha).toBe(sha(1));

    const accepted = resumeStackLand(drifted.state, { acceptHeadSha: sha(0xbad) });
    if (!accepted.ok) throw new Error(accepted.refusal);
    expect(accepted.state.status).toBe("running");
    expect(accepted.state.pause).toBeNull();
    expect(accepted.action).toStrictEqual({
      ...reissued(action, accepted),
      expectedHeadSha: sha(0xbad),
    });
    const merging = step(accepted.state, succeed(accepted.action));
    expect(merging.action).toStrictEqual({
      type: "merge_layer",
      revision: merging.state.revision,
      number: 1,
      expectedHeadSha: sha(0xbad),
      expectedBaseRef: "main",
    });
  });

  it("pauses when the merge refuses a moved head", () => {
    const { state, action } = started([1, 2]);
    const merging = step(state, succeed(action));
    const refused = step(merging.state, {
      revision: merging.state.revision,
      type: "merge_refused",
      number: 1,
      refusal: "head_changed",
      observedHeadSha: sha(0xbad),
    });
    expect(refused.state.pause).toStrictEqual({
      reason: "head_drift",
      number: 1,
      resumeAt: "verify_head",
      expectedHeadSha: sha(1),
      observedHeadSha: sha(0xbad),
    });
    const other = step(merging.state, {
      revision: merging.state.revision,
      type: "merge_refused",
      number: 1,
      refusal: "not_mergeable",
      observedHeadSha: null,
    });
    expect(other.state.pause).toStrictEqual({
      reason: "merge_refused",
      number: 1,
      resumeAt: "verify_head",
      refusal: "not_mergeable",
    });
  });

  it("pauses on a head moved while its checks ran", () => {
    let current = started([1, 2]);
    for (let i = 0; i < 4; i++) current = step(current.state, succeed(current.action));
    expect(current.action?.type).toBe("await_checks");
    const moved = step(current.state, {
      revision: current.state.revision,
      type: "checks_settled",
      number: 2,
      headSha: sha(0xbad),
      outcome: "passed",
    });
    expect(moved.state.pause).toStrictEqual({
      reason: "head_drift",
      number: 2,
      resumeAt: "await_checks",
      expectedHeadSha: rebasedSha(2),
      observedHeadSha: sha(0xbad),
    });
    const accepted = resumeStackLand(moved.state, { acceptHeadSha: sha(0xbad) });
    expect(accepted.ok && accepted.action).toStrictEqual({
      type: "await_checks",
      revision: moved.state.revision + 1,
      number: 2,
      headSha: sha(0xbad),
    });
  });

  it("waits on pending checks, pauses on failed ones, and awaits them again on resume", () => {
    let current = started([1, 2]);
    for (let i = 0; i < 4; i++) current = step(current.state, succeed(current.action));
    const awaiting = present(current.action);
    if (awaiting.type !== "await_checks") throw new Error("expected await_checks");
    const pending = step(current.state, {
      ...succeed(awaiting),
      outcome: "pending",
    } as StackLandEvent);
    expect(pending.state).toStrictEqual(current.state);
    expect(pending.action).toStrictEqual(awaiting);
    const failed = step(current.state, {
      ...succeed(awaiting),
      outcome: "failed",
    } as StackLandEvent);
    expect(failed.state.pause).toStrictEqual({
      reason: "checks_failed",
      number: 2,
      resumeAt: "await_checks",
      headSha: rebasedSha(2),
    });
    const resumed = resumeStackLand(failed.state, { acceptHeadSha: null });
    expect(resumed.ok && resumed.action).toStrictEqual(reissued(awaiting, resumed));
  });

  it("pauses on a layer that is not ready, or not on the trunk", () => {
    const { state, action } = started([1, 2]);
    const base = succeed(action);
    const waiting = step(state, { ...base, gates: "pending" } as StackLandEvent);
    expect(waiting.state.pause).toStrictEqual({
      reason: "layer_not_ready",
      number: 1,
      resumeAt: "verify_head",
      status: "waiting",
    });
    const conflicted = step(state, { ...base, mergeability: "dirty" } as StackLandEvent);
    expect(conflicted.state.pause).toMatchObject({
      reason: "layer_not_ready",
      status: "conflicted",
    });
    const draft = step(state, { ...base, draft: true } as StackLandEvent);
    expect(draft.state.pause).toMatchObject({ reason: "layer_not_ready", status: "draft" });
    const moved = step(state, { ...base, baseRef: "dev" } as StackLandEvent);
    expect(moved.state.pause).toStrictEqual({
      reason: "base_changed",
      number: 1,
      resumeAt: "verify_head",
      expectedBaseRef: "main",
      observedBaseRef: "dev",
    });
  });

  it("pauses on a refused retarget and a conflicted rebase, retrying each on resume", () => {
    let current = started([1, 2]);
    current = step(current.state, succeed(current.action));
    current = step(current.state, succeed(current.action));
    const retarget = present(current.action);
    const refused = step(current.state, {
      revision: current.state.revision,
      type: "retarget_refused",
      number: 2,
      refusal: "frozen",
    });
    expect(refused.state.pause).toStrictEqual({
      reason: "retarget_refused",
      number: 2,
      resumeAt: "retarget_next",
      refusal: "frozen",
    });
    const retried = resumeStackLand(refused.state, { acceptHeadSha: null });
    expect(retried.ok && retried.action).toStrictEqual(reissued(retarget, retried));

    current = step(current.state, succeed(retarget));
    const rebase = present(current.action);
    const conflicted = step(current.state, {
      revision: current.state.revision,
      type: "rebase_conflicted",
      number: 2,
    });
    expect(conflicted.state.pause).toStrictEqual({
      reason: "rebase_conflicted",
      number: 2,
      resumeAt: "rebase_next",
    });
    const again = resumeStackLand(conflicted.state, { acceptHeadSha: null });
    expect(again.ok && again.action).toStrictEqual(reissued(rebase, again));
    if (!again.ok) throw new Error(again.refusal);

    const refusedRebase = step(again.state, {
      revision: again.state.revision,
      type: "rebase_refused",
      number: 2,
      refusal: "too_expensive",
    });
    expect(refusedRebase.action).toBeNull();
    expect(refusedRebase.state.pause).toStrictEqual({
      reason: "rebase_refused",
      number: 2,
      resumeAt: "rebase_next",
      refusal: "too_expensive",
    });
    expect(StackLandStateSchema.parse(refusedRebase.state)).toStrictEqual(refusedRebase.state);
    const retriedRebase = resumeStackLand(refusedRebase.state, { acceptHeadSha: null });
    expect(retriedRebase.ok && retriedRebase.action).toStrictEqual(reissued(rebase, retriedRebase));
  });

  it("stops before verifying stop_on_layer, once", () => {
    let current = started([1, 2, 3], { stopOnLayer: 2 });
    for (let i = 0; i < 5; i++) current = step(current.state, succeed(current.action));
    expect(current.action).toBeNull();
    expect(current.state.pause).toStrictEqual({
      reason: "stop_on_layer",
      number: 2,
      resumeAt: "verify_head",
    });
    const resumed = resumeStackLand(current.state, { acceptHeadSha: null });
    if (!resumed.ok) throw new Error(resumed.refusal);
    expect(resumed.action).toMatchObject({ type: "verify_head", number: 2 });
    const run = runToEnd(resumed.state, resumed.action);
    expect(run.state.status).toBe("completed");
  });

  it("pauses at once when stop_on_layer is the bottom layer", () => {
    const { state, action } = started([1, 2], { stopOnLayer: 1 });
    expect(action).toBeNull();
    expect(state.pause).toStrictEqual({
      reason: "stop_on_layer",
      number: 1,
      resumeAt: "verify_head",
    });
  });

  it("aborts on a closed layer, and on request; finished runs accept nothing", () => {
    const { state, action } = started([1, 2]);
    const closed = step(state, { ...succeed(action), state: "closed" } as StackLandEvent);
    expect(closed.state.status).toBe("aborted");
    expect(closed.state.abort).toStrictEqual({ reason: "layer_closed", number: 1 });
    expect(closed.action).toBeNull();

    const requested = step(state, { type: "abort" });
    expect(requested.state.abort).toStrictEqual({ reason: "requested", number: null });

    const paused = step(state, { ...succeed(action), headSha: sha(0xbad) } as StackLandEvent);
    const abortedWhilePaused = step(paused.state, { type: "abort" }).state;
    expect(abortedWhilePaused.status).toBe("aborted");
    expect(abortedWhilePaused.pause).toBeNull();
    expect(roundTrip(abortedWhilePaused)).toStrictEqual(abortedWhilePaused);
    expect(advanceStackLand(paused.state, succeed(action))).toStrictEqual({
      ok: false,
      refusal: "not_running",
    });

    const done = runToEnd(state, action).state;
    for (const finished of [closed.state, requested.state, done]) {
      expect(advanceStackLand(finished, { type: "abort" })).toStrictEqual({
        ok: false,
        refusal: "finished",
      });
      expect(resumeStackLand(finished, { acceptHeadSha: null })).toStrictEqual({
        ok: false,
        refusal: "finished",
      });
    }
  });

  it("refuses an event for another layer or another step", () => {
    const { state, action } = started([1, 2]);
    expect(
      advanceStackLand(state, { ...succeed(action), number: 2 } as StackLandEvent),
    ).toStrictEqual({
      ok: false,
      refusal: "unexpected_event",
    });
    expect(advanceStackLand(state, { revision: 0, type: "retargeted", number: 1 })).toStrictEqual({
      ok: false,
      refusal: "unexpected_event",
    });
  });

  it("refuses to accept a head unless paused on a moved head", () => {
    const { state, action } = started([1, 2], { stopOnLayer: 1 });
    expect(resumeStackLand(state, { acceptHeadSha: sha(5) })).toStrictEqual({
      ok: false,
      refusal: "accept_head_sha_not_allowed",
    });
    const running = resumeStackLand(state, { acceptHeadSha: null });
    if (!running.ok) throw new Error(running.refusal);
    const drifted = step(running.state, {
      ...succeed(running.action),
      headSha: sha(0xbad),
    } as StackLandEvent);
    expect(resumeStackLand(drifted.state, { acceptHeadSha: "HEAD" })).toStrictEqual({
      ok: false,
      refusal: "invalid_head_sha",
    });
    expect(action).toBeNull();
  });

  it("recovers a merge that happened but was not recorded", () => {
    const { state, action } = started([1, 2]);
    const merging = step(state, succeed(action));
    const recovered = resumeStackLand(merging.state, { acceptHeadSha: null });
    expect(recovered).toStrictEqual({ ok: true, state: merging.state, action: merging.action });

    const observed = {
      ...succeed(action),
      revision: merging.state.revision,
      state: "merged",
    } as StackLandEvent;
    const advanced = step(merging.state, observed);
    expect(advanced.state.merged).toStrictEqual([{ number: 1, mergeCommitSha: null }]);
    expect(advanced.action).toStrictEqual({
      type: "retarget_next",
      revision: advanced.state.revision,
      number: 2,
      baseRef: "main",
      expectedHeadSha: sha(2),
    });

    const elsewhere = step(merging.state, { ...observed, headSha: sha(0xbad) } as StackLandEvent);
    expect(elsewhere.state.abort).toStrictEqual({ reason: "merged_at_other_head", number: 1 });
    expect(elsewhere.state.pause).toBeNull();

    const otherBase = step(merging.state, { ...observed, baseRef: "dev" } as StackLandEvent);
    expect(otherBase.state.abort).toStrictEqual({ reason: "merged_into_other_base", number: 1 });

    const open = { ...observed, state: "open" } as StackLandEvent;
    const stillOpen = step(merging.state, open);
    expect(stillOpen.state).toStrictEqual(merging.state);
    expect(stillOpen.action).toStrictEqual(merging.action);

    const retargeted = step(merging.state, { ...open, baseRef: "dev" } as StackLandEvent);
    expect(retargeted.action).toBeNull();
    expect(retargeted.state.pause).toMatchObject({
      reason: "base_changed",
      observedBaseRef: "dev",
    });
    const unready = step(merging.state, { ...open, gates: "unmet" } as StackLandEvent);
    expect(unready.state.pause).toMatchObject({ reason: "layer_not_ready", status: "waiting" });
  });

  it("refuses an outcome reported for an earlier action", () => {
    const { state, action } = started([1, 2]);
    const merging = step(state, succeed(action));
    const refused = step(merging.state, {
      revision: merging.state.revision,
      type: "merge_refused",
      number: 1,
      refusal: "busy",
      observedHeadSha: null,
    });
    const resumed = resumeStackLand(refused.state, { acceptHeadSha: null });
    if (!resumed.ok) throw new Error(resumed.refusal);
    expect(resumed.action?.type).toBe("verify_head");
    expect(advanceStackLand(resumed.state, succeed(action))).toStrictEqual({
      ok: false,
      refusal: "stale_event",
    });
  });

  it("keeps each layer's planned upstream for its rebase after the layer below is rebased", () => {
    let current = started([1, 2, 3]);
    const rebases: StackLandAction[] = [];
    while (current.action !== null) {
      if (current.action.type === "rebase_next") rebases.push(current.action);
      current = step(current.state, succeed(current.action));
    }
    expect(rebases.map((a) => a.type === "rebase_next" && [a.number, a.upstreamSha])).toStrictEqual(
      [
        [2, sha(1)],
        [3, sha(2)],
      ],
    );
  });

  it("pauses when the next layer's head moves before its rebase, and rebases the accepted one", () => {
    let current = started([1, 2]);
    for (let i = 0; i < 3; i++) current = step(current.state, succeed(current.action));
    const rebase = present(current.action);
    expect(rebase.type).toBe("rebase_next");
    const moved = step(current.state, {
      revision: current.state.revision,
      type: "rebase_head_moved",
      number: 2,
      observedHeadSha: sha(0xbad),
    });
    expect(moved.state.pause).toStrictEqual({
      reason: "head_drift",
      number: 2,
      resumeAt: "rebase_next",
      expectedHeadSha: sha(2),
      observedHeadSha: sha(0xbad),
    });
    const accepted = resumeStackLand(moved.state, { acceptHeadSha: sha(0xbad) });
    expect(accepted.ok && accepted.action).toStrictEqual({
      ...reissued(rebase, accepted),
      expectedHeadSha: sha(0xbad),
    });
  });

  it("refuses to plan on an empty trunk or a malformed head", () => {
    expect(planStackLand(request([1], { trunk: "" }))).toStrictEqual({
      ok: false,
      refusal: "invalid_trunk",
    });
    expect(
      planStackLand({ ...request([]), layers: [requestLayer(1, { headSha: "HEAD" })] }),
    ).toStrictEqual({ ok: false, refusal: "invalid_head_sha" });
  });

  it("refuses a layer number or an event value a stored state could not hold", () => {
    expect(planStackLand(request([0, 1]))).toStrictEqual({
      ok: false,
      refusal: "invalid_pull_number",
    });
    let current = started([1, 2]);
    for (let i = 0; i < 3; i++) current = step(current.state, succeed(current.action));
    const at = { revision: current.state.revision, number: 2 };
    expect(advanceStackLand(current.state, { ...at, type: "rebased", headSha: "" })).toStrictEqual({
      ok: false,
      refusal: "invalid_event",
    });
    expect(
      advanceStackLand(current.state, {
        ...at,
        type: "rebase_head_moved",
        observedHeadSha: "HEAD",
      }),
    ).toStrictEqual({ ok: false, refusal: "invalid_event" });
  });

  it("refuses a request with a missing layer", () => {
    const layers = [requestLayer(1), requestLayer(2), requestLayer(3)];
    delete layers[1];
    expect(planStackLand({ ...request([]), layers })).toStrictEqual({
      ok: false,
      refusal: "missing_layer",
    });
  });

  it("reads back no run that skipped its stop_on_layer", () => {
    const { state } = started([1, 2], { stopOnLayer: 1 });
    expect(StackLandStateSchema.safeParse(state).success).toBe(true);
    expect(
      StackLandStateSchema.safeParse({ ...state, status: "running", pause: null }).success,
    ).toBe(false);
    expect(
      StackLandStateSchema.safeParse({
        ...state,
        status: "running",
        pause: null,
        stopPassed: true,
      }).success,
    ).toBe(false);
    const late = started([1, 2], { stopOnLayer: 2 });
    let current = late;
    for (let i = 0; i < 5; i++) current = step(current.state, succeed(current.action));
    expect(current.state.pause?.reason).toBe("stop_on_layer");
    expect(
      StackLandStateSchema.safeParse({ ...current.state, status: "running", pause: null }).success,
    ).toBe(false);
  });

  it("reads back no state the reducer could not have reached", () => {
    const { state } = started([1]);
    const forged = (patch: Partial<StackLandState>) =>
      StackLandStateSchema.safeParse({ ...state, ...patch }).success;
    expect(forged({})).toBe(true);
    expect(forged({ step: "retarget_next", revision: 3 })).toBe(false);
    expect(forged({ step: "merge_layer" })).toBe(false);
    expect(forged({ status: "completed", revision: 2 })).toBe(false);
    expect(forged({ merged: [{ number: 9, mergeCommitSha: null }], revision: 2 })).toBe(false);
    expect(
      forged({
        status: "paused",
        revision: 2,
        pause: { reason: "rebase_conflicted", number: 1, resumeAt: "rebase_next" },
      }),
    ).toBe(false);
    expect(
      forged({
        status: "aborted",
        revision: 2,
        pause: { reason: "stop_on_layer", number: 1, resumeAt: "verify_head" },
      }),
    ).toBe(false);
  });

  it("reads back a completed run only where the reducer completes one", () => {
    const below = started([1, 2], { upToPull: 1 });
    const verified = step(below.state, succeed(below.action));
    const merged = step(verified.state, succeed(verified.action));
    expect(merged.state.step).toBe("retarget_next");
    expect(StackLandStateSchema.safeParse({ ...merged.state, status: "completed" }).success).toBe(
      false,
    );
    const retargeted = step(merged.state, succeed(merged.action));
    expect(retargeted.state.step).toBe("rebase_next");
    expect(
      StackLandStateSchema.safeParse({ ...retargeted.state, status: "completed" }).success,
    ).toBe(false);
    expect(
      StackLandStateSchema.safeParse({ ...retargeted.state, aboveRebased: true }).success,
    ).toBe(false);
    const done = runToEnd(merged.state, merged.action).state;
    expect(done.status).toBe("completed");
    expect(StackLandStateSchema.safeParse(done).success).toBe(true);
    expect(StackLandStateSchema.safeParse({ ...done, step: "retarget_next" }).success).toBe(false);
  });

  it("reads back a pause only at the step that raises it", () => {
    const { state, action } = started([1, 2]);
    let current = { state, action };
    while (current.state.step !== "rebase_next")
      current = step(current.state, succeed(current.action));
    const pause = { reason: "checks_failed", number: 2, resumeAt: "await_checks", headSha: sha(2) };
    expect(
      StackLandStateSchema.safeParse({ ...current.state, status: "paused", pause }).success,
    ).toBe(false);
    expect(
      StackLandStateSchema.safeParse({
        ...current.state,
        step: "await_checks",
        status: "paused",
        pause,
      }).success,
    ).toBe(true);
    const verifying = started([1, 2]).state;
    expect(
      StackLandStateSchema.safeParse({
        ...verifying,
        revision: 1,
        status: "paused",
        pause: { reason: "merge_refused", number: 1, resumeAt: "verify_head", refusal: "no" },
      }).success,
    ).toBe(false);
  });

  it("round-trips every state through JSON and the schema", () => {
    const { state, action } = started([1, 2, 3], { stopOnLayer: 2 });
    const seen: StackLandState[] = [state];
    let current = { state, action };
    while (current.state.status !== "completed") {
      current =
        current.action === null
          ? (() => {
              const resumed = resumeStackLand(current.state, { acceptHeadSha: null });
              if (!resumed.ok) throw new Error(resumed.refusal);
              return resumed;
            })()
          : step(current.state, succeed(current.action));
      seen.push(current.state);
    }
    for (const s of seen) expect(roundTrip(s)).toStrictEqual(s);
  });
});
