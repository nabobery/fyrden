# Testing Fyrden

## Tiers

| Tier | Where | Runs in | Command |
|---|---|---|---|
| Unit | `apps/web`, `packages/{git-core,domain,runner-providers,api-contract,sdk,cli,testing}`, `tools/{ci,loadtest}` | Node (plain Vitest) | `pnpm turbo run test` |
| Workerd integration | `apps/api`, `packages/adapters-cloudflare` | workerd via `@cloudflare/vitest-plugin`, with local D1, R2, KV, Queues and Durable Objects | `pnpm turbo run test` |
| Shuffle guard | workerd suites | the same, in random file and test order with several seeds | `pnpm turbo run test:shuffle` |
| Dry-run deploy | both Workers | wrangler bundling | `pnpm turbo run deploy:dry-run` |
| Local end to end | both Workers under one `wrangler dev`, with the real service binding; the web UI in Chromium through Playwright (the file finder's keyboard path in Firefox and WebKit too), every page checked with axe (WCAG 2.x A and AA); hostile Markdown and Mermaid stay inert; a pull request opened from a pushed branch, discussed, its files drawn by the diff renderer (hostile file names and lines inert; highlighted by Highlights in workers, by Shiki where Highlights cannot load or WebAssembly cannot run, off the workers once they fail, never start or answer with errors, as text when nothing highlights or a step stalls, a file that fails to draw as text with its threads, threads and unsent replies kept; axe in both colour schemes), commented on from the keyboard, replied to, resolved and a suggestion applied, reviewed, brought up to date with its base and squash-merged, another's conflict resolved in the web editor from the keyboard (a resolution refused after the base moved, its edit kept apart from the conflicts read again), and a long file drawn a window of lines at a time; no form takes a post from another origin, a file named `*.data` opens and the pages' data is never cached; a file's page with and without JavaScript (numbered lines agreeing with the renderer's rows over LF, CR-LF, a lone CR and no final line ending; canonical line links, selection, go to line and repeat navigation; a large file paged in fixed blocks, a range kept across them; its whole text read at the pinned commit, a raw answer that fails or isn't text leaving the plain lines; highlighting exactly at and just over its limits; the fall back to plain text down the highlighter's steps; Fjord's colours in both schemes and a scheme change that keeps every row); the REST API as stock `gh` calls it through the web origin (`/api/v3`, `Authorization: token`, a list's `Link` to its next page); a file's blame (`blame-ui.test.ts`, from a fast-import history pushed without deltas): drawn whole with one row per group after a single ranges request, ranges past the server's window arriving, a large file opening at its top while its ranges are still coming, a deep link into 3,000 annotation rows landing on its line and held there as the rest of the blame arrives, a blame of more slices than a visit walks on its own paused after 8 requests and finished through Continue, an earlier version over the 4 MiB object cap leaving `object_limit` lines (checked through both Workers first), a lone carriage return and a file past the annotation cutoff keeping the table (opened at the line the reader had reached, line 1 too when a tall row above it is drawn shorter in the table, and the page left where it was for a reader still above the file), a busy answer waited out on the page's clock (nothing asked again before its time) and counted, and a restarted run asked for from the start (both by intercepting the ranges route), the table without JavaScript keeping its attributions through three Continues, and axe in each state but the table past the cutoff (the lone carriage return's table, too slow for axe at 2,000 lines; a page served without script checked as served, its scripts taken out by the browser's parser); and, with fyrden-api alone, an agent's whole workflow: an MCP client signs its user in with OAuth 2.1 (PKCE, a resource indicator, a DPoP-bound token), creates a repository, gets a git token, pushes with stock git, browses, reads a file as a resource at a commit, commits a verified change, downloads an archive, forks, and sets an expiry the reaper leaves it alone before (the deletion is `expiry.test.ts`'s); then an agent acting for that user under a grant (its own token exchanged for a DPoP-bound one) makes a scratch repository that expires, is refused a direct push by a pull-request ruleset its user is not, and is stopped by revoking the grant; and pull requests, checked with stock git: merged by merge, squash and rebase, within one repository and from a fork (opened by an agent through MCP); a fork's branch updated by the base's maintainers only while its author allows it; approvals gone stale after a push to the base and to the fork, the merge refused until the exact head is approved; conflicts resolved through REST and MCP as a merge commit on the head branch; and an agent following its user's activity feed (each item once in its latest state, forged cursors refused with 410, a removed collaborator's items purged); global search's page from the header's box, its scope prompt, real refusals and its form resetting to page 1 without JavaScript (results themselves come in route tests: the repair job that projects them runs in the API's maintenance cron, which the combined `wrangler dev` cannot trigger). Webhook redelivery (`webhook-redelivery.test.ts`) needs a public https URL that forwards to the test's receiver, since the server posts only to public https addresses: it runs when `FYRDEN_E2E_WEBHOOK_URL` and `FYRDEN_E2E_WEBHOOK_PORT` (the local port the URL forwards to) are set, and is skipped otherwise | Node driving workerd and the browser (Playwright's Chromium, Firefox and WebKit must be installed: `pnpm --filter @fyrden/ci-tools exec playwright install chromium firefox webkit`) | `pnpm turbo run test:e2e` |
| Smoke | a deployed instance | Node | `node tools/ci/src/smoke.ts <api-url> <web-url>` |
| Git interoperability | `tools/ci/interop`: real git (and JGit) against `fyrden-api` under `wrangler dev` | Node driving git and workerd | `pnpm --filter @fyrden/ci-tools test:interop` |
| MCP conformance | `tools/ci/conformance`: the MCP conformance suite (pinned version, the 2026-07-28 requirement set) against `fyrden-api` under `wrangler dev`, with a per-check baseline of known failures, and the authorization server metadata scenario | Node driving the suite (needs network for `npx`) | `pnpm --filter @fyrden/ci-tools test:conformance` |
| REST API fuzzing | `tools/ci/schemathesis`: Schemathesis (pinned version) generates requests for every operation in the OpenAPI document (coverage, fuzzing and stateful phases) against `fyrden-api` under `wrangler dev`, with seeded data to point at; any server error or undocumented response fails | Node driving Schemathesis through `uvx` (needs uv and network) | `pnpm --filter @fyrden/ci-tools test:schemathesis` |
| Self-hosted runner | `tools/ci/runner`: a pinned gitea/runner release (`RUNNER_VERSION`, 6.0.0 or 5.4.1; the binary downloaded once to `~/.cache/fyrden-runner` and checked against the SHA-256 pinned in `binary.ts`) in Docker against `fyrden-api` under `wrangler dev`: it registers with a minted token, runs a job of a run started through the test Worker's run seam, and the job's result, output and whole log (R2 chunks named by the run object's manifest, contiguous from row 0, holding every row the runner sent as the test Worker recorded its UpdateLog calls, the final ack covering the final call) are checked | Node driving Docker (needs the daemon and `node:24-slim` pinned by its multi-platform digest in `images.ts`, for the runner and the job container alike, pulled when missing; CI keeps the suites' images in the Actions cache) | `RUNNER_VERSION=6.0.0 pnpm --filter @fyrden/ci-tools test:runner` |
| Parser fuzzing | `packages/git-core/fuzz` | Node (Vitest), time-boxed | `pnpm --filter @fyrden/git-core fuzz` |
| Mutation testing | `packages/git-core`, one `src/` directory per run | Stryker | `FYRDEN_MUTATION_SCOPE=<scope> pnpm --filter @fyrden/git-core mutation` |

Pushes to `main` run the unit, workerd, shuffle (three
seeds, each seed's pass of the API's suite split across four jobs by Vitest's
`--shard`, gathered in one required check), dry-run
and end-to-end tiers, MCP conformance and REST API fuzzing (one job,
`contract-run`, gathered by the required `contract` check, which deploys also
wait for), and the interoperability subset with the current pinned git.
Pull requests select those jobs from changed paths and Turbo task inputs,
while static checks always run. Unknown paths select every job. Pull requests
that change order-sensitive code (see "Whole-suite order" below) run six
shuffle seeds instead of three, split the same way and gathered in the same
required check. See
[CI performance](operations/ci-performance.md#pull-request-job-selection).
Pull requests also run mutation testing
(incremental) for the `git-core` scopes they change, and the self-hosted runner
tier (both releases) when they change the runner protocol, the run object, the
domain's CI code, the harness, its setup or the workflows
(`tools/ci/src/select-runner.ts`); pushes to `main`
always run it. The nightly workflow runs both runner releases too, and
every interoperability case on every pinned git, long fuzzing budgets, the
shuffle guard with ten seeds per package (ten parallel jobs of one randomly
seeded pass each), a full mutation run of every scope, and whole blames of
frozen public files against the pinned git.

`git-core` and `domain` run under plain Node on purpose: it proves they do not
depend on the Workers runtime.

The README's screenshots, demo video and terminal recordings in `docs/assets/`
come from the same seeded stack the gallery uses. `pnpm demo:assets` rebuilds
them; it runs only by hand, never in CI. CI runs only `tools/demo`'s unit tests,
which pin the file names the README links. `tools/demo/README.md` lists what it
needs and how to rebuild one group at a time.

### What CI reuses

- **Turbo task results.** The lint, typecheck, dry-run, package coverage and
  API coverage jobs restore their Turbo cache from their last passing run (this
  pull request's, else `main`'s), so a task whose inputs did not change replays
  its logs and outputs (an API shard's blob report included) instead of
  running (`.github/actions/turbo-cache`). The shuffle guard, end-to-end and
  mutation runs are never cached. A test that reads, or a compiled file that
  imports, a file outside its own package and its workspace dependencies must
  name that file in the package's `turbo.json` `inputs` for each task that
  reads it (`test`, `test:coverage`, `typecheck`), or a change to it would
  replay a stale pass.
- **Mutation results.** See [Coverage and mutation testing](#coverage-and-mutation-testing).
- **Pull request job selection.** The `detect` job gates test jobs using
  changed paths and Turbo's resolved task inputs (`tools/ci/src/select-ci.ts`).
  Its summary records the selection. Required checks accept a skipped job
  only when detection succeeded and explicitly left that job out. Transit
  hashes exclude each package's tests, so test-only changes keep downstream
  caches unless a consumer explicitly names the changed test input.

### Test workers on a local machine

Locally, `git-core`, `adapters-cloudflare`, `apps/api` and `apps/web` run at
most two Vitest workers each; on CI (`CI` set) Vitest picks its own number.
`FYRDEN_TEST_WORKERS=<n>` overrides both, also through `pnpm turbo run`. The cap
is per package run: Turbo runs several packages' tests at the same time, so on
a machine short of memory add `--concurrency=1` to heavy runs (`test`,
`test:coverage`, `test:shuffle`), for example
`FYRDEN_TEST_WORKERS=1 pnpm turbo run test --concurrency=1`.

## Verification by stage

Use local checks for development feedback and pull request CI for broad
automated verification. Select checks from the changed behavior, affected
callers and test infrastructure. Record each command, its result and the
revision or uncommitted diff it covers. Reuse a result while its relevant
source, configuration, fixtures and runtime inputs remain unchanged. Moving
from review to commit or push does not itself invalidate a result.

| Stage | Evidence needed |
|---|---|
| Implementation and initial review | Observe the regression fail for the intended reason, then pass with the fix. Run affected unit and workerd tests, relevant caller tests, and lint and typechecks affected by the change. For browser behavior, exercise the affected journey. Documentation-only changes need consistency, link and diff checks. |
| Review fixes and push | Rerun checks whose inputs or covered behavior changed. Expand coverage when a finding exposes a broader failure. A full local suite is not a prerequisite for every commit or push. Publication still needs the task's authorization. |
| Pull request CI | Use the configured coverage, shuffle, end-to-end, interoperability, contract, dry-run and applicable mutation or runner jobs. Inspect job selection and actual results for the current PR revision. |
| Merge | Require all required checks and applicable additional jobs to pass. Close the gaps below and verify behavior not established by automated checks. Record the tested head and base, including the merge revision when CI tests it. Pending, failed, cancelled, missing or unexpectedly skipped checks remain unresolved. |

### Close coverage gaps before merge

- **Whole-suite order.** Changes to alarms, the outbox, jobs, concurrency or
  workerd test setup need more shuffled orders on the final inputs. The CI
  selector (`ORDER_SENSITIVE` in `tools/ci/src/select-ci.ts`) runs six seeds
  instead of three for those pull requests, each split across the four
  shards, and the required shuffle check waits for every one. Confirm
  `shuffle-passes=[1,2,3,4,5,6]` in the `detect` summary. Each test file runs
  in its own workerd runtime with its own storage, so the split keeps apart
  only files of different shards; the nightly workflow's ten whole passes
  against `main` let them meet. Run `pnpm turbo run test:shuffle` locally to
  reproduce a failing seed, when a change could couple files through state
  outside workerd (such as the Node global setup), or when the change affects
  order and the selector left it at three seeds; then extend the selector too.
  A nightly result for an older revision is not evidence for a changed
  branch.
- **Mutation.** Require passing results for affected `git-core` scopes even
  though mutation jobs are not repository-required checks. The CI selector
  selects scopes from changed source directories or mutation configuration;
  changes only to tests or shared helpers can select no scope. Incremental
  results also reuse outcomes for unchanged mutants. When a scope's test
  assertions, fixtures or helpers change, require a full run under the current
  inputs, such as `FYRDEN_MUTATION_SCOPE=<scope> pnpm --filter @fyrden/git-core
  exec stryker run --incremental --force`. A passing `--force` CI run on the
  same inputs, such as the nightly mutation job, can supply this evidence. Each
  scope's score uses only the fast tests that
  `packages/git-core/stryker/scopes.mjs` selects for it, so a new exported
  function needs a test in that set. See
  [Coverage and mutation testing](#coverage-and-mutation-testing).
- **Integration and load.** Check the workflow on the branch being tested for
  runner and other conditional jobs. Verify changed user or API flows that
  existing checks do not exercise. The end-to-end suite's
  `tools/ci/e2e/push-load.test.ts` runs four agents pushing three commits
  each to their own branches with stock git, but CI runs none of the
  `tools/loadtest` scenarios. For concurrency or load changes, run a relevant
  scenario from `tools/loadtest` (see `tools/loadtest/README.md`) and restore
  any temporary overrides afterward. Record unavailable runtimes, credentials and skipped
  cases as gaps rather than passes.

When CI is unavailable or lacks a needed case, run the corresponding checks in
a supported local environment or report the missing evidence. A clean code
review does not replace execution evidence. Once broad CI results cover the
current change, independent verification targets remaining behavior and
boundaries rather than repeating the same suites.

### Wait for actionable results

Run long local commands with a completion notification and retain their logs.
Use event-driven CI watching when available. The coordinating session yields
while checks run, then reads the failing job and relevant excerpts when action
is needed. Keep full logs on disk and pass concise failure summaries to the
worker responsible for the fix. Keep local checks within the worker and
concurrency limits in
[Test workers on a local machine](#test-workers-on-a-local-machine), including
focused checks that start workerd or build the application.

## Writing workerd tests

- **Fixtures a global setup provides go to every file of their Vitest
  project, serialized, once per file.** `apps/api` keeps its large chunked
  upload and import fixtures (23 MiB) in a project of their own,
  `api-chunked`: a new test reading `inject("chunkedFixtures")` goes in that
  project's file list in `vitest.config.ts`, and a new large fixture gets a
  project of its own the same way.
- **Storage is isolated per file, not per test.** Use `uniqueId()` from
  `@fyrden/testing` for every Durable Object name, R2 key and D1 row, so tests
  pass in any order. The shuffle guard catches tests that depend on order.
- Import `env` and `exports` from `cloudflare:workers`; helpers such as
  `runInDurableObject`, `evictDurableObject` and `applyD1Migrations` come from
  `cloudflare:test`.
- D1 migrations are applied by `apps/api/test/setup/apply-migrations.ts`, in
  one batch for each database; `apps/api/test/migrations.test.ts` checks the
  result equals `applyD1Migrations`'s.
  `apps/api/test/d1-schema.test.ts` keeps each database's schema in
  `apps/api/migrations/<database>.expected.sql`, which `fyrden deploy` and
  `fyrden doctor` compare deployments with: a new migration updates it with
  `vitest run -u`. CI refuses a change to a migration already on the base
  branch (`tools/ci/src/check-migrations.ts`).
- Each Durable Object schema test upgrades an object from a frozen fixture of
  every released version, the latest included (`test/fixtures/do-schemas/`),
  and fails unless the newest fixture is the latest version: a new migration
  adds the fixture of its own version. `expected.sql` follows the code, so only
  those fixtures catch an edit to a released migration.
- Every workerd test file captures logs (`test/setup/log-capture.ts`) and fails
  if a line contains an unredacted token.
- An error thrown inside a Durable Object and caught by the test is still
  reported by workerd as uncaught. Test-only RPC methods return errors as
  values instead.
- Mock outbound HTTP with `@msw/cloudflare` (`setupNetwork()`), not by stubbing
  `fetch`.
- Locally, Durable Object alarms fire on their own when they are due (an
  outbox drain a second after every change, a job's next slice), and a slow
  run lets them fire in the middle of a test. `apps/api/test/setup/hold-alarms.ts`
  holds every `apps/api` workerd test's clock a day ahead (fake `Date`, from before each file's
  `beforeAll`), so none fires on its own: a test that needs one runs it, with
  `runDurableObjectAlarm(stub)` (only an alarm still pending) or the object's
  `alarm()`. A test may set the clock itself; the next test finds it held again.
- Wait on explicit signals, never on sleeps or wall-clock polling: under a full
  parallel run, timings stretch several times. Deployed Durable Objects run other
  requests during R2 awaits, but the local pool does not, so race tests pause
  code at explicit hooks. `setTimeout`, `setInterval` and the `sleep` helper are
  lint errors in test files, `tools/ci`'s suites and their helpers included
  (`biome.json`); a deliberate exception (a test of a timeout itself, a yield
  whose length does not change the outcome, a deadline for failing, a process's
  exit, the end-to-end tests' `eventually` for a running server's background
  work) carries a `biome-ignore` saying why. In a browser, Playwright's clock
  moves the page's timers on (`live-ui.test.ts`).
- Never assert on elapsed time. A cost bound is asserted as work done: rows
  read or written, commits walked (a walk's `maxCommits`), steps a function
  reports. A benchmark prints times only when `FYRDEN_BENCH=1` and asserts
  nothing on them; `performance` is a lint error in test files, so its one
  clock carries a `biome-ignore` saying so.
- The API test pool disables remote bindings. `pnpm --filter @fyrden/api dev`
  runs locally. Running `wrangler dev` directly without `--local` can connect
  to the signed-in account and incur usage. With Wrangler 4.156.1, `--local`
  disables the remote proxy for the primary Worker only (measured 2026-12-13).
  Temporary API configs always omit the remote-only Analytics SQL binding,
  including when the API runs alongside the web or runner Worker. Cost tests
  check the query and parameters, use fixture rows for pricing, and check
  the 503 response with the proxy disabled. Schemathesis supplies an empty
  dataset through a test entry point so both report routes can succeed.
  Only a live binding can verify the SQL dialect and dataset name.
- End-to-end tests start `wrangler dev --local` only through `startWranglerDev`
  (`tools/ci/e2e/wrangler-dev.ts`): ports the OS reports free, taken right
  before the start, and a fresh pair if one was taken meanwhile. Its `stop()`
  is the only teardown. wrangler runs in a process group of its own (its
  `bin` script is a launcher that cannot pass SIGKILL on to the CLI and
  workerd under it), and `stop()` signals the whole group: SIGTERM, SIGKILL
  after a 10 s grace, resolving only once every process has exited and the
  output pipes have closed (a process exited but not reaped yet counts as
  gone: an orphan's reaper, such as a CI runner, may come late or never). A test run that ends first (it exits, or SIGINT,
  SIGTERM or SIGHUP ends it) kills the groups it still owns. A suite removes
  the state directory after it, never before. The e2e `hookTimeout` (60 s,
  `tools/ci/vitest.e2e.config.ts`) leaves a teardown room for the browser's
  close, the grace and the cleanup.
- For changes to alarms, the outbox, jobs, concurrency or workerd test setup,
  complete the
  [whole-suite order checks](#close-coverage-gaps-before-merge) before merge.

## Flake triage

A test that passes and fails on the same code has a nondeterministic input or
a race in the test far more often than a bug worth deleting it over. Before
skipping or deleting one, check each of these and reproduce with the failing
run's flags, shard and seed (the shuffle guard runs with
`--sequence.shuffle.files --sequence.shuffle.tests` and prints the seed):

1. **Randomness.** `Math.random` in the test, or a production seam that draws
   from it (`RunDO.jitter` defaults to `Math.random`). Pin the seam in the
   test.
2. **Timed polling.** `vi.waitFor`, `vi.waitUntil` or `expect.poll`. Wait on
   an explicit signal instead.
3. **An unheld outbox or alarm.** A drain or job slice that runs during the
   test. Keep the held clock (`apps/api/test/setup/hold-alarms.ts`) and run
   the alarm the test needs itself.
4. **`page.unroute`.** See the trap below.
5. **A browser assertion's timeout.** The end-to-end tests assert on pages
   with `see` from `tools/ci/e2e/web-stack.ts`, Playwright's `expect`
   configured with a 20 s timeout; their plain `expect` is Vitest's. A
   Playwright `expect` imported directly keeps Playwright's 5 s default
   (verified: [Playwright timeouts](https://playwright.dev/docs/test-timeouts)),
   too short for server work on a loaded CI runner. Use `see`, and give a
   longer wait its own timeout.

Delete a flaky test only when the production path it covers is unreachable
and the tests that remain cover the invariants it checked; name both in the
commit message.

The end-to-end suite runs in file order only. Nine of its files are serial
scenarios, where a test builds on the repository, organization or page an
earlier test in the file left behind, and they fail under
`--sequence.shuffle.tests` (seeds 11 and 29, measured locally):
`ci-settings-ui`, `image-preview-ui`, `issues-ui`, `organizations-ui`,
`releases-ui`, `required-checks`, `runners-ui`, `search-ui` and `web-ui`
(each `tools/ci/e2e/<name>.test.ts`). Give each test its own setup before a
nightly job shuffles tests within these files.

Traps already proven here:

- **Shadowing a Durable Object's RPC method** with an own property: the
  Vitest Workers pool refuses the call ("The RPC receiver does not implement
  the method"), so the stub never runs (#57). Replace a plain instance field
  instead.
- **Awaiting a Durable Object's own promise** from a test can resume the test
  in that object's I/O context, and the test's next I/O (accepting a socket)
  throws (#61). Record the outcome and wait for it by round trips.
- **Faking timers after opening a live socket.** `vi.useFakeTimers()` without
  `shouldAdvanceTime` stops the timers the socket's work waits on
  (unverified in workerd). The held clock fakes only `Date` and keeps it
  advancing (#7).
- **`page.unroute` while a request is held.** Taking a page's last route off
  turns interception off, and Chromium drops a request it intercepted but has
  not reported yet (measured on Chromium 153, #103). Route through
  `route` in `tools/ci/e2e/web-stack.ts`, which keeps a pass-through route
  on the page so a helper's `unroute` never takes the last one off; never
  call `unrouteAll` on such a page.
- **The file view's hand-off.** The blob page keeps its plain lines in the DOM
  until the renderer's drawing has rows, so for a moment a line's text
  appears twice. Wait for `.file-view[data-drawn="file"]` or
  `.file-view[data-drawn="text"]` before matching text (#223).

`packages/testing/test/hygiene-guards.test.ts` baselines existing locations
of these idioms: `Math.random`, timed polling, `Date.now() - x` (not
`x - Date.now()`) and a literal seed passed to an `fc.*` call in tests;
`.unroute`, string-eval `setTimeout`, Playwright's own `expect` and
`page.getByRole("status")` without a name in the end-to-end suite; and a few
comment rules from `AGENTS.md`.

`packages/testing/test/hygiene-baseline.json` identifies each occurrence by
repository-relative path and matching line with normalized whitespace.
Private docblocks use the member's line. Duplicate entries track repeated
occurrences. Remove an entry when its occurrence goes away; update its path
or snippet when adjusting an existing occurrence. New occurrences fail even
when another is removed. Line numbers appear only in added-hit diagnostics,
so unrelated edits above an occurrence do not change its identity.

The other traps above (RPC shadowing, a Durable Object's own promise, fake
timers, the file view's hand-off) are not checked automatically.

## Coverage and mutation testing

Coverage is Istanbul: V8 coverage is not supported in workerd (verified:
https://developers.cloudflare.com/workers/testing/vitest-integration/known-issues/).
`git-core` and `domain` have an 80% line floor.

Stryker mutation testing runs one scope, a directory under `git-core/src/`, per
run (`FYRDEN_MUTATION_SCOPE`, default `protocol`; `stryker/scopes.mjs` lists
the scopes). It runs the scope's tests once per mutant through Stryker's
command runner: its Vitest runner does not switch mutants under Vitest 5, and
the TypeScript 7 compiler has no API for its tsconfig rewriting. Because the
whole command runs per mutant, each scope runs a fast subset of the tests
(its own test directory without the slow git-oracle files); the full suite
still runs on every pull request. Tests run under a private `TMPDIR` that is
removed after each mutant, since `--bail` skips the tests' cleanup hooks.
Each mutant's run is also capped at 3 GB of resident memory
(`FYRDEN_MUTANT_MAX_RSS_MB`): some mutants allocate without bound (a growth
condition mutated to `true` doubles typed arrays on every call) and would
exhaust the machine, a CI runner included, long before Stryker's timeout. A
run over the cap is killed and its mutant counts as detected.

The score must not drop below the recorded baseline, which the config
enforces as `break` (the baseline rounded down; see the note under the
table). Stryker's timeout is 60 s: a mutant that makes a test wait forever
fails at Vitest's 30 s test timeout and counts as killed, so only a loop that
never yields times out (with Stryker's default, slow runs on a busy machine
were counted as timed out, that is detected, even for string-literal
mutants). A pull request gets a mutation job only for the scopes it changed
(their source directory, or every scope when the mutation setup changed;
`tools/ci/src/select-mutation.ts`). Each runs `--incremental` from the
cached results of that pull request's last passing run of the scope, else of
the nightly full run: without per-test coverage (command runner) Stryker
reuses every mutant whose own code did not change, so only the full nightly
run sees a change elsewhere that weakens the tests. Results are keyed by the
mutation setup they were made under (Stryker's config and scopes, git-core's
Vitest config), and only results made under the pull request's own setup are
restored: after a change to it, on `main` before the next nightly run or in
the pull request itself, a scope runs every mutant and saves its results for
the next push. When neither exists (a new
scope, or the caches were evicted), the scope runs every mutant instead, so
the gate is never skipped, and a passing run saves its results for the pull
request's next push.

Stryker 10 cannot instrument two TypeScript patterns safely (measured): an
`as` expression as the left operand of `|` or `&` loses its parentheses when
printed, so `(flags[i] as number) | SEEN` runs as `flags[i] as (number |
SEEN)` and the bit operation disappears; and `(x as number)++` makes the
update-operator mutator throw. Files with either are left out of their scope,
with a warning naming them, until the code avoids the pattern (a non-null
assertion or a local variable does). They are listed below.

| Scope | Baseline | Killed outright | Mutants | Not mutated (pattern above) | `break` | Recorded |
|---|---|---|---|---|---|---|
| `src/protocol` | 86.2% | 84.8% | 1,249 | | 84 | 2026-10-11 \* |
| `src/object` | 80.1% | 77.7% | 1,178 | | 77 | 2026-10-11 \* |
| `src/hash` | 89.4% | 88.3% | 751 | `sha1dc.ts` | 88 | 2026-10-11 \* |
| `src/refs` | 87.4% | 83.3% | 246 | | 87 | 2026-10-11 |
| `src/pack` | 77.7% | 74.7% | 1,924 | `crc32.ts`, `existence-filter.ts` | 77 | 2026-10-12 |
| `src/pack-write` | 68.7% | 65.2% | 1,132 | `compaction-plan.ts` | 68 | 2026-10-11 |
| `src/graph` | 67.0% | 59.3% | 570 | `bitset.ts`, `generation.ts`, `merge-base.ts`, `reachability.ts` | 59 | 2026-10-11 \* |
| `src/reader` | 74.5% | 61.4% | 581 | | 61 | 2026-10-11 \* |
| `src/receive-pack` without the push object checks † | 61.5% | 57.6% | 1,778 | | 61 | 2026-10-12 |
| `push-fsck` †: `fsck.ts`, `gitmodules.ts`, `special-names.ts`, `git-config.ts` in `src/receive-pack` | 69.7% | 66.2% | 1,631 | | 69 | 2026-10-12 |
| `src/upload-pack` | 56.0% | 55.6% | 932 | `commits.ts`, `reach.ts`, `shallow.ts` | 56 | 2026-10-11 |
| `src/diff` (its git-oracle tests left out: too slow per mutant) | 82.1% | 80.0% | 987 | | 80 | 2026-10-15 |
| `src/merge` (its git-oracle tests left out: too slow per mutant) | 79.7% | 77.2% | 518 | | 77 | 2026-10-15 |
| `src/blame` (its git-oracle, fixture and vector-generating tests left out) | 92.8% | 87.3% | 2,102 | | 92 | 2026-11-08 ‡ |

The baseline counts timed-out mutants as detected, as Stryker does.
\* Measured on a busy machine with Stryker's default timeout, under which
slow runs were counted as timeouts (detected); their `break` is the share
killed outright, rounded down, until the nightly full run (60 s timeout)
re-records them. The other rows were measured with the 60 s timeout.
† `src/receive-pack` (66.4%, 61.1% killed outright, 2,831 mutants on
2026-10-11) grew past what one CI job can run (3,409 mutants, about six hours)
and was split: the push object checks became `push-fsck`, which runs only
their own tests.
‡ Measured in CI, on the pull request that added the scope, with every mutant run
(no cached results yet) and the 60 s timeout.

## Markdown rendering

Measured on an Apple M4 running macOS 26.5.2 with workerd 1.20261101.1,
compatibility date 2026-10-01. A one-off script used the bundler and local
workerd launcher in `tools/bench/code-rendering` to run the web Worker's
`markdownHtml`. Each case used a fresh process and 16 requests.
The input repeated the ASCII unit below to 32,768 bytes, cutting the final
repetition at the limit. The script timed only the synchronous render with
`performance.now()` inside the isolate after reading the request body.

| Unit (escaped newlines) | First render | Median of next 15 |
| --- | ---: | ---: |
| `A paragraph about the repository and its files.\n\n` | 25 ms | 10 ms |
| ``## Usage\n\n- **Install** [tool](./tool)\n- Run `tool`\n\n`` | 73 ms | 58 ms |
| `\| A \| B \|\n\|---\|---\|\n\| x \| y \|\n\n` | 77 ms | 52 ms |

Even the prose median used the full 10 ms target before React rendering or
other request work. A 32 KiB limit alone gives too little headroom for SSR.
Repository Markdown stays client-rendered. The browser highlights up to 200
code blocks and 64 KiB of code per page on the main thread. These timings
measure neither browser highlighting nor deployed CPU.

## Blame's limits and how they were measured

The benches below measure locally, on an Apple arm64 Mac, and the limits are Proposed.
The three `run.ts` benches run in workerd 1.20261101.1; the two Vitest benches run in
Node, as all of git-core's tests do. Deployed figures are named as deployed where they appear.
Benches run only under `FYRDEN_BENCH=1`, on the pinned Node.

| Bench | Command | Shows |
|---|---|---|
| CPU per primitive | `FYRDEN_BENCH=1 node tools/bench/blame/run.ts --only=cpu` | ns per counted unit, in one idle workerd isolate |
| Delta-base cache retention | `FYRDEN_BENCH=1 node tools/bench/blame/run.ts --only=retention` | What the 8 MiB charge holds in workerd: 8.01 MiB at most |
| Churn | `FYRDEN_BENCH=1 node tools/bench/blame/run.ts --only=memory` | The high-water with no forced collection |
| Allocation boundaries | `FYRDEN_BENCH=1 pnpm --filter @fyrden/git-core exec vitest run test/reader/blame-memory.bench.test.ts` | Live buffers at each boundary, and what a decoded state holds against its charge |
| Charge against bytes built | `FYRDEN_BENCH=1 pnpm --filter @fyrden/git-core exec vitest run test/reader/blame-work.bench.test.ts` | Units a long delta chain charges |

Retention with heap counted depends on the runtime: Node 24 held up to 10.66 MiB
where Node 26 held 7.54 and workerd 8.01. So the Node bench holds only buffers to
the charge, and **workerd's figure is the evidence** for the 512 bytes an entry. It
isn't in CI: nothing fails if it moves, so rerun it when the reader, its cache or
workerd's version changes.

```sh
FYRDEN_BENCH=1 node tools/bench/blame/run.ts --only=retention
```

| Object | 1 B | 64 B | 1 KiB | 4 KiB | 16 KiB | 64 KiB |
|---|---:|---:|---:|---:|---:|---:|
| Retained, MiB: JS heap and backing stores, after forced collection, against 8 MiB charged | 3.72 | 4.28 | 6.74 | 7.73 | 7.97 | 8.01 |

Measured on 2026-11-07 in local workerd 1.20261101.1, through the inspector, against a
new reader after a warming pass, with the recent-locations map included.

The limits: `BLAME_DECODING_WORK`, 512 Mi units with weights delta-program 30 and
tree-scan 3, and engine work of 8,000,000 a slice, checked between commit steps: the step that
reaches it still finishes, so a slice can do more. Worst primitives, locally: inflate
1.6 ns a unit, a dense delta program 17.9 a byte, a tree scan 3.8, alignment 137.
8,000,000 units of the worst of everything is 3.9 s by that arithmetic: an estimate, not
a bound on a slice. Deployed, in one colo, the final engine read 2.3 to 3.6 times local
per case, which puts the same work at about 12.1 s against the 30 s limit. Not deployed: a whole slice through the real reader with
R2 under it. Memory isn't settled: garbage isn't bounded by the charges, and deployed
instances reset intermittently after dense delta work, with the cause unverified. The
deployed runs were made on 7 and 8 November 2026, in one colo, on bench and probe deployments;
their raw results are kept outside the repository.

Alignment's rules come from black-box probing, so generated pairs check them too. `blame.git-oracle.test.ts`
runs each generator at `FYRDEN_BLAME_SEARCH` pairs, 5,000 by default, against the
pinned git's line diff (`git diff-tree -p -U0`, many pairs at once), not its blame.
Whatever the engine settles has to be git's answer. Pairs a larger search
found wrong stay in the test, shrunk.

For whole histories the oracle is plain `git blame`, which follows whole-file renames;
the engine doesn't.
So a settled line must be git's commit and source line from the same path, and a line
git takes from another path must be unresolved, for any reason. The `filename` git prints
is evidence only one way: git can follow a rename and come back to the name (f to g to
f). It's compared as bytes, with git's quoting of unusual names undone. Where git might follow a rename, the engine refuses as `rename_possible`: a parent
with no file of this kind at the path whose change removes another path, or, in a merge,
a parent that may hold an identical copy under another name, or a check that passes its
budget of 256 trees or 8 MiB of trees. Each rename probe in `blame.git-oracle.test.ts`
states git's own answer for every line as well as the engine's, so a change in what git
follows fails even where the engine refuses everything. Eight seeded histories rename,
copy and delete paths around the blamed file.

The nightly `blame-fixtures` job compares whole blames of `lib/application.js`,
`lib/router/index.js`, `merge-ort.c` and `read-cache.c` at frozen commits with git
2.53.0: no settled line differs from git's (unresolved lines aren't compared, though every
line git takes from another path must be one of them), and each file's settled lines no
fewer than its first run under the rename rule, counted exactly (523 of 661, 660 of 673, 5,281 of 5,286 and 3,954 of
3,995; the first two lose lines to renames). The frozen
hashes cover each line's commit, line and path. A failure names only commit ids, line
numbers and paths. git's own blame and diff sources are never fixtures, and a test keeps
them out.

### The web view's annotation cutoff

The renderer draws each annotation as a React subtree and DOM node whatever is on screen,
so blame's view gives it at most 5,000 rows (`ANNOTATION_CUTOFF`, `apps/web/app/lib/blame.ts`)
and keeps the plain table past that. Measured on 2026-11-11 in headless Chromium (Playwright
1.63) on an Apple-silicon Mac, `@pierre/diffs` 1.6.2 drawing plain text in `VirtualizerContext`
with one-line annotation rows, by a throwaway harness (not kept): 150 jumps spread over the
page and back, one run each.

| Lines | Annotations | Script per jump | Heap after GC | DOM nodes |
|---:|---:|---:|---:|---:|
| 10,000 | 0 | 9.0–10.6 ms | 6.4 MiB | 833 |
| 10,000 | 5,000 | 11.1 ms (21.3 at 4× CPU) | 17.2 MiB | 36,088 |
| 20,000 | 10,000 | 19.2 ms (14.1 with none) | 31.0 MiB | 71,088 |
| 100,000 | 50,000 | 127.9 ms (52.5 with none) | 144.9 MiB | 351,088 |
| 100,000 | 100,000 | 256.7 ms | 246.5 MiB | 701,338 |

No line moved after settling at the positions sampled. The renderer's own position for a
line missed by 216 to 1,176 px once annotation rows were drawn, and didn't correct itself;
measuring the drawn row and scrolling by the difference (`ScrollTarget`,
`apps/web/app/lib/scroll-target.ts`) reached it after one correction in every case tried. Not
measured: Firefox, Safari, a phone, highlighted text, multi-line rows, continuous scrolling.

### Runs and the attempt mark

Each slice writes its attempt mark on the run's row and waits on `ctx.storage.sync()`
before it works, then moves the row when it publishes. Measured on 2026-11-09 in local
workerd 1.20261101.1 (vitest), walking `f.txt` of the blame fixture one step a request,
three runs with the same result:

| Per request | Rows written |
|---|---:|
| A slice after the first: the mark, then the publish | 4: the mark 1, the publish 3 |
| The first request: the run created, its start, one slice | 13 |

The publish counts 3 because SQLite counts the index entries of the moved `touched_at`
and `expires_at` with the row. So the mark adds 1 to the 3 a slice already writes. It
counts toward the account's rows written a day.

`sync()` took 0 ms in each of 16 calls, at the 1 ms resolution of workerd's clock, which
moves only across I/O. That's the local cost only; its deployed latency isn't measured.

Whether a synced mark survives a reset isn't tested here. In this harness `ctx.abort()`
fails the test with an error no code can catch, `abortAllDurableObjects()` while a
request waits stops the test pool's worker, and `evictDurableObject()` waits for
requests to finish, so it can't land mid-slice. Even a harness that worked couldn't tell
a synced mark from an unsynced one: a reset from outside lands only at an `await`, and
local workerd commits a turn's writes before the next one. The guarantee relied on is
Cloudflare's: `sync()` resolves once pending writes complete. A deployed probe that
writes, syncs and resets itself would verify it.

## Log masking's matchers and how they were measured

A task's log-mask matchers are kept between log requests (`MaskMatcherCache`,
`apps/api/src/do/run/mask-cache.ts`), each holding a reservation of its estimate
from the run object's memory pool. Two benches run in local workerd 1.20261101.1,
only under `FYRDEN_BENCH=1`, and assert nothing about time. Neither is in CI, so
rerun them when the masker, its matchers or workerd's version changes.

| Bench | Command | Shows |
|---|---|---|
| Masker time | `FYRDEN_BENCH=1 pnpm --filter @fyrden/api exec vitest run test/ci.secrets.masking.test.ts -t "masker bench" --silent=false` | ms to mask 100 rows of 200 chars, cold and with the task's kept matchers; one upload of 240 `::add-mask::` rows; the request after it, extended or built again |
| Kept matchers' retention | `FYRDEN_BENCH=1 node tools/bench/mask/run.ts` | V8 heap and backing stores a kept cache retains, after forced collection, against `MaskMatcherCache.bytes`, over nine mask shapes |

Measured on 2026-11-22 on the Linux x64 dev VM, two rounds back to back of the
change that added the cache against its base:

| Case, full secret allowance (5 secrets, 32,430 bytes of masked forms) | Before | After |
|---|---:|---:|
| 100 rows of 200 chars, built from every mask (mean of 50) | 5.30, 5.20 ms | 4.84, 5.20 ms |
| The same with the task's kept matchers (mean of 50) | — | 0.76, 0.86 ms |
| One upload of 240 `::add-mask::` rows, each registering a value (mean of 3) | 3,790, 4,089 ms | 88, 96 ms |
| The next request: kept and extended, or built from every mask (mean of 3) | built 31, 27 ms | extended 27, 30 ms; built 33, 36 ms |

The estimate is 1.4 to 5 times what workerd retains in every shape (82 to 96 bytes
a trie node at the caps); the constants and the shapes are in `mask.ts` and
`tools/bench/mask/src/shapes.ts`.

## The runner provider contract

Every runner provider passes one suite
(`packages/runner-providers/testing/contract.ts`). Three things it asks of a
hosted one are decisions:

- **An instance id is never given to another instance**, also once the first
  is gone. A handle is kept to tear down later, perhaps twice: if its id came
  to name a later instance, that would remove another job's machine.
- **While its service fails, `status`, `teardown` and `listOrphans` reject**,
  and nothing is answered from a cache. An empty list allows another purchase;
  a `gone`, or a teardown that is done, leaves a machine billed and forgotten
  when it is not so.
- **What stands behind it in its tests has pages of at most 100 instances**,
  whatever the real service has. The suite compares a list of 120 whole, so a
  provider that reads only the first page is found only when a page is shorter
  than that. The suite does not check the limit itself. A page size stated by
  each provider's test was left out: no hosted provider exists yet to use it.
  Reconsider it with the first one, if its stand-in cannot have such pages.

## Writing git-core tests

- Tests come first (see `AGENTS.md`). Parsers get a fast-check property suite
  (encode then parse round-trips) and a fuzz test that mutates valid objects
  and expects only typed errors.
- Give every bound a fixed case too (the value at a limit, the first one
  past it). Property inputs are random, so a mutant that only they can catch
  dies in some runs and not others, and the mutation score moves with it.
- Compare with git itself wherever git can be the oracle. The object tests
  write a seeded corpus of well-formed and mutated trees, commits and tags
  with `git hash-object --literally` and require `git fsck` to report the same
  findings as `parseTree`, `parseCommit` and `parseTag`.
- Code that uses the storage ports (`PackStore`, `RefStore`, `BlockCache`,
  `MemoryBudget`) tests against the in-memory fakes from
  `@fyrden/git-core/testing`. Every implementation of a port, fake or
  Cloudflare adapter, runs the same contract suite
  (`describeRepoStoreContract` and the others) from that module.

## Git interoperability

`@fyrden/git-core/testing/git-cli` (also exported as `@fyrden/testing/git-cli`)
runs a real `git` with an isolated `HOME` and fixed author dates, so object ids
are reproducible. It can feed git's stdin and return its output as bytes. Set
`FYRDEN_GIT_BINARY` to test a specific git build.

### The interoperability matrix

`tools/ci/interop` runs cases ported from git's own test suite (git.git `t/`,
v2.53.0) against `fyrden-api` under `wrangler dev`, with one git binary per
run (`FYRDEN_GIT_BINARY`). Each case runs the same git commands against
Fyrden and against an oracle, a bare repository served by the same git's own
`upload-pack` and `receive-pack` over `file://` and configured like Fyrden
(push options advertised, `refs/pull/` hidden, fsck on receive), and compares
refs, objects, shallow boundaries and `--porcelain` output, with `git fsck`
on everything fetched. The bootstrap admin provisions a separate token for
the repository owner for each case. This gives each case its own write
budget and repositories.

The catalogue (`tools/ci/interop/cases/`) cites the script and test name of
each case. Every test of the cited scripts is either ported or listed as not
ported with a reason (other transports, server hooks or configuration Fyrden
does not have, client-side behaviour); `tools/ci/test/interop-catalogue.test.ts`
checks that bookkeeping, and with `FYRDEN_GIT_SOURCE` pointing at a git source
tree it checks it against the scripts themselves. Scripts: `t5500-fetch-pack`,
`t5516-fetch-push`, `t5533-push-cas`, `t5537-fetch-shallow`,
`t5538-push-shallow`, `t5543-atomic-push`, `t5545-push-options`,
`t5546-receive-limits`, `t5551-http-fetch-smart`, `t5700-protocol-v1`,
`t5702-protocol-v2`, `t5704-protocol-violations`.

Cases marked `fast` form the pull request subset; `FYRDEN_INTEROP_FULL=1`
runs them all, and `FYRDEN_INTEROP_PLAN=paid` serves fetches the Paid way.
Deliberate differences from git are cases with a note: Fyrden's upload-pack
speaks protocol v2 only, does not advertise `filter`, `server-option`,
`wait-for-done` or packfile URIs, and sends only objects reachable from its
refs (git's own v2 server sends any object it has).

| git | Why | Runs |
|---|---|---|
| 2.53.0 | current release, as developers run it | every pull request (subset) and nightly (all cases, Free and Paid) |
| 2.43.7 | newest maintenance release of the 2.43 line, which Ubuntu 24.04 LTS ships ([packages.ubuntu.com](https://packages.ubuntu.com/noble/git)) | nightly |
| 2.39.5 | newest maintenance release of the 2.39 line, which Debian 12 ships ([packages.debian.org](https://packages.debian.org/bookworm/git)) | nightly |
| the runner image's git | newest release, unpinned: an early warning | nightly |

Pinned releases are built from their kernel.org tarballs, checked against the
SHA-256 in `tools/ci/interop/git-versions.txt`, by
`tools/ci/interop/build-git.sh <version> <prefix>` (CI caches the build). To
run the matrix locally against another git:

```sh
tools/ci/interop/build-git.sh 2.39.5 /tmp/git-2.39.5
FYRDEN_GIT_BINARY=/tmp/git-2.39.5/bin/git FYRDEN_INTEROP_FULL=1 \
  pnpm --filter @fyrden/ci-tools test:interop
```

A deliberately planted protocol bug (ls-refs without the `peeled` attribute,
in a copy of the repository served through `FYRDEN_INTEROP_ROOT`) failed 7
of the 27 pull request cases.

### A second protocol v2 client: JGit

isomorphic-git cannot be the second client (it has no protocol v2
upload-pack), and libgit2 has no protocol v2 client (its 1.9.7 smart
transport sends no `Git-Protocol` header and has no `ls-refs`; checked in the
source). JGit has fetched with protocol v2 by default since 5.11
([release notes](https://wiki.eclipse.org/JGit/New_and_Noteworthy/5.11)) and
pushes with v0. `tools/ci/interop/jgit/FyrdenJGit.java` is a small client over
JGit core, run as a single source file by the runner's default Java (17); the
jars (JGit 7.8.0 and its three runtime dependencies) come from Maven Central,
pinned with their SHA-256 in `jgit/jars.txt` and fetched by
`jgit/fetch-jars.sh`. `jgit.test.ts` runs nightly with the current git; set
`FYRDEN_JGIT_CLASSPATH` to run it locally.

## MCP conformance

`tools/ci/conformance/mcp.test.ts` runs the MCP conformance suite's server
scenarios for the 2026-07-28 revision (`--requirements 2026-07-28`) against a
local `fyrden-api`, through a proxy that adds a token (the suite sends none and
Fyrden's MCP server takes no anonymous request). Known failures are listed one
check at a time in `mcp-expected-failures.yml`: checks that need the suite's
own fixture tools, resources and prompts, and features Fyrden does not offer
(completion, the tasks extension, tools that ask for input). A new
failure, or a listed check that starts passing, fails the run; update the
baseline in the same change. The authorization code grant scenario needs a
person to sign in and consent, so it is not run here.

## REST API fuzzing

`tools/ci/schemathesis/rest.test.ts` runs Schemathesis against a local
`fyrden-api`, from the API's own `/api/openapi.json`. Before the run it
bootstraps a user and creates what path parameters point at: a repository
with a README, an organization with a team, and an agent. Operations that
would remove those targets (deleting or transferring the repository, deleting
the agent) get disposable ones of their own. Two checks apply:
`not_a_server_error` and `response_schema_conformance`; a 4xx the document
describes passes. The local rate limits are raised for the run (a copy of
`wrangler.jsonc` beside the original, removed afterwards), because at the
real limits most generated requests are refused with 429 before they reach an
operation; the test reads the run's HAR report and fails if any request was
rate limited. A failure prints the run's seed: rerun Schemathesis with
`--seed` to reproduce it.

## Fuzzing

The git-core tests mutate valid inputs for a fixed number of runs. The
nightly fuzzer (`packages/git-core/fuzz`) does the same for a time budget per
target: fast-check edits seed corpora (`test/corpus` packs and protocol
violations, valid protocol messages, objects from the corpus packs) with
byte flips, inserts, deletes, repeated runs, rewritten pkt-line lengths, edge
32-bit words and splices between seeds. Targets: pkt-line and side-band
readers, protocol v2 requests and advertisements, receive-pack requests and
push bodies, pack parsing, delta application, `.idx` reading, commit, tag and
tree parsing, and `.gitmodules` config parsing. Each may throw only its typed
error (the config parser and `.gitmodules` checks may not throw at all).

Bounds: inputs up to 1 MiB; each input within `FYRDEN_FUZZ_INPUT_MS` (2,000
ms by default, measured after it returns, so a parser that never returns is
caught by the job timeout); live memory (heap plus ArrayBuffers after a
garbage collection) under `FYRDEN_FUZZ_MAX_LIVE_MB` (1,024), resident memory
under `FYRDEN_FUZZ_MAX_RSS_MB` (2,048) and the heap under Node's
`--max-old-space-size=1536`; parsers run with explicit limits (a 72 MiB
memory budget for pack parsing). A finding fails the
run and writes the input to `FYRDEN_FUZZ_OUT`; `FYRDEN_FUZZ_SEED` reproduces a
run and `FYRDEN_FUZZ_SECONDS` sets the budget (10 by default, 150 nightly).

Coverage-guided fuzzing with Jazzer.js was considered and not adopted: it is a
native module built for Linux x86_64, macOS and Windows only, it does not run
TypeScript fuzz targets directly, and it integrates with Jest, not Vitest
([jazzer.js](https://github.com/CodeIntelligenceTesting/jazzer.js)).
