---
id: tests-determinism
name: Deterministic tests
paths:
  - "apps/**/test/**"
  - "packages/**/test/**"
  - "tools/ci/**"
  - "**/vitest.config.*"
  - "**/turbo.json"
  - "biome.json"
---

Workerd storage is shared within a file. Require `uniqueId()` from
`@fyrden/testing` for each DO name, storage key and row a test touches.
Look for collisions under reordered tests and fixtures that leak state.

Tests wait on explicit signals, such as hooks or returned values, rather
than wall-clock sleeps, timed polling or an alarm happening to be pending.
Drive required alarms explicitly. Assert cost as rows, commits or steps,
never elapsed time. Benchmarks print times only under `FYRDEN_BENCH=1`.
Honor deliberate exceptions documented by a `biome-ignore` with its reason
as specified in `docs/testing.md`; check that the reason applies.

The ban on sleeps and timers is a test determinism rule. It does not forbid
justified production timers, timeouts, retries or scheduling. Evaluate those
against their runtime contracts, resource bounds and cancellation behavior.

End-to-end tests start Wrangler only through `startWranglerDev` in
`tools/ci/e2e/wrangler-dev.ts` and use its `stop()` teardown. A change to
alarms, outbox, jobs or test setup needs shuffle verification. Tests that read
files outside their package/dependencies must list them in the package's
Turbo task inputs to prevent stale cached passes.

A change that skips or deletes a flaky test must show the "Flake triage" in
`docs/testing.md` was done: `Math.random` or `RunDO.jitter`, `vi.waitFor` or
`expect.poll`, an unheld outbox or alarm, `page.unroute`, and a browser
assertion's timeout (end-to-end tests assert on pages with `see` from
`tools/ci/e2e/web-stack.ts`, 20 s; a Playwright `expect` imported directly
keeps its 5 s default) ruled out. Accept the deletion only when the
production path is unreachable and remaining tests cover its invariants.
Flag the proven traps listed there: shadowing a Durable Object RPC method
(#57), awaiting a Durable Object's own promise from a test (#61), fake timers
without `shouldAdvanceTime` after opening a live socket, taking a page's last
route off while a request is held (#103; `page.unrouteAll` on a page routed
through `web-stack.ts`'s `route` too), and matching file text before
`.file-view[data-drawn]` settles (#223). A new occurrence of an idiom that
`packages/testing/test/hygiene-guards.test.ts` baselines needs a reason.
