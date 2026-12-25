# CI performance

What makes Fyrden's CI slow, what was changed to speed it up, and how each
claim was measured. Record new measurements here with their commands, so the
next change starts from evidence rather than estimates.

## Baseline (pull requests, 2026-11-05 to 2026-11-11)

Measured from GitHub Actions job timestamps of 57 successful first-attempt
pull request runs. These jobs overlap, so their medians do not add up to the
run's duration.

| Measured | Median |
| --- | ---: |
| Whole successful pull request run | 25.1 min (15.9 min on 2026-10-11 to 14) |
| One shuffle seed (the slowest job in all 57 runs) | 19.7 min |
| End to end | 8.3 min |
| One API coverage shard | 6.8 min |
| Lint, typecheck, audit, dry-run | 48 s |

A cold mutation run of the `blame` scope (no cached baseline) ran all 2,367
mutants in about 218 minutes. Mutation is not a required check.

## Changes and their evidence

### API fixtures sent only to the files that read them

The Cloudflare Vitest pool sends every value a global setup provides with each
test file it runs, serialized (verified in `@cloudflare/vitest-plugin`
1.4.12, `send()` in `dist/pool/index.mjs`). A project also receives the root
project's values (verified in vitest 5.0.3, `TestProject.getProvidedContext`).
`apps/api` provided 25.21 MiB to each of its 278 files (measured), 23.02 MiB
of it the chunked upload and import fixtures that two files read.

The chunked fixtures now live in a Vitest project of their own, `api-chunked`.
Measured with the Vitest Node API after a run: the `api` project's provided
context is 2.19 MiB per file, `api-chunked`'s 23.03 MiB for its 2 files. That
is about 0.65 GB serialized per full pass instead of about 7.0 GB.

`vitest list --filesOnly --json` gives the same 278 files before and after,
each in exactly one project.

Local full run, one fixed seed, 10-core laptop, `CI=1 FYRDEN_TEST_WORKERS=4`,
each variant once, with other light work on the machine (directional only):

```sh
pnpm --filter @fyrden/api exec vitest run --sequence.shuffle.files --sequence.shuffle.tests --sequence.seed=683778754
```

| Config | Files | Tests | Duration |
| --- | ---: | ---: | ---: |
| Before (one project) | 278 passed | 3,805 passed | 378 s |
| After (two projects) | 278 passed | 3,805 passed | 297 s |

Not yet measured: the saving on a hosted runner. Compare three runs of each
on the same runner class before quoting a CI number.

### Turbo task results kept between runs

`.github/actions/turbo-cache` restores `.turbo/cache` for the static, package,
API shard and end-to-end (web build only) jobs, keyed by runner OS,
architecture, Node version and job. Turbo's task hashes decide what replays.
Before saving, `tools/ci/src/prune-turbo-cache.ts` keeps only the entries
this job's runs used (from `TURBO_RUN_SUMMARY` summaries), so the archive does
not grow with every run. A failed job saves nothing.

Verified locally: a pruned cache still replays every task of the run that
wrote it (2 of 2 cached). An audit of test reads outside their package found
three undeclared inputs, now in `apps/api/turbo.json`, `apps/web/turbo.json`
and `packages/cli/turbo.json`.

Not yet measured: hit rates, archive sizes and restore times on CI.

### Mutation runners only for changed scopes, with pull request baselines

The `detect` job lists the scopes a pull request changed
(`tools/ci/src/select-mutation.ts`). The matrix gets only those, so a pull
request that changes no scope uses no mutation runner instead of 14. A passing
scope saves its incremental results for the pull request's next push. A
restore prefers those, then the nightly run's results.

Results are keyed by scope and by the mutation setup they were made under
(`mutation-nightly-v2-<scope>:<setup>-`, `mutation-pr-v2-<scope>:<setup>-`),
and a pull request restores only results made under its own setup: Stryker's
command runner reuses every unchanged mutant's outcome, so results from
another setup would pass without testing it. The scope ends at a colon because
the old prefix `mutation-incremental-pack-` also matched `pack-write`'s
entries. Until the first nightly run under these keys, a pull request that
changes a scope runs it in full.

### Pull request job selection

`tools/ci/src/select-ci.ts` now gates package coverage, API coverage,
end-to-end, contract, interoperability and shuffle jobs in
[ci.yml](../../.github/workflows/ci.yml). Static checks always run. The
`detect` summary records each output, the selected packages and the reason.
The runner tier keeps its separate selector. Pushes and manual runs select
every job, so deployment on `main` still waits for the full checks.

The selector matches changed paths against the resolved inputs of each
coverage task and its dependencies in `pnpm turbo run test:coverage
--dry=json`. The root `transit` task excludes `test/**`, `*.test.ts`,
`*.test.tsx`, Vitest configs and `tsconfig.test.json`. Exported helpers under
`testing/` remain source inputs. A package's own coverage task still reads
its tests, and consumers explicitly name cross-package fixtures and helpers
in their task inputs. For example, `tools/ci` names the API runner protocol,
`test/helpers/runner-proto.ts`, `apps/api/src/ci/artifacts/runtime-token.ts`,
`apps/api/wrangler.jsonc` and `pnpm-lock.yaml` in its test and coverage inputs,
and the root `test` and `test:coverage` tasks include
`tools/ci/interop/build-git.sh` and `tools/ci/interop/git-versions.txt` (inherited
by package overrides via `$TURBO_EXTENDS$`). `packages/testing/test/turbo-inputs.test.ts`
scans every workspace package's `test/` directory against Turbo's resolved
inputs so undeclared cross-package reads fail CI.

Measured locally with Turbo 2.11.10: plain `--affected --dry=json` still
selects API coverage for a test-only change in `packages/testing/test/` or
`packages/domain/test/`, even with those transit exclusions. Package-level
`turbo.json` changes also select dependents. Turbo's default selection uses
packages rather than task inputs, as documented in its
[configuration reference](https://github.com/vercel/turborepo/blob/main/apps/docs/content/docs/reference/configuration.mdx#affectedusingtaskinputs).
The CI selector therefore uses the resolved task inputs instead of plain
`--affected`. Its real-workspace tests verify that testing's own tests select
only testing coverage, domain's cron test also selects the testing package
that names it, and domain source selects API coverage. Shared testing source
and binaries, root configuration, dependency changes and unknown paths select
everything. Deleted package files with no remaining reader and deleted or
renamed documentation Markdown files also select everything. CodeRabbit policy
files select testing coverage; root Markdown documents with no executable
consumers use static checks alone.

The required check names stay unchanged. `check`, `shuffle` and `contract`
always run and reject detection failures, cancellations, and unexpected
skips. A job may be skipped only after successful detection explicitly
outputs `false` for it. Each passing `e2e` and `shuffle-run` matrix shard
uploads a completion marker artifact, and `check` and `shuffle` verify every
expected shard marker is present so a shard cancelled before runner assignment
cannot pass the gate silently. The shuffle gate accepts a skipped `shuffle-run`
only when both suite outputs are `false`, and expects a marker for every seed
in `shuffle-passes` (three, or six for order-sensitive API changes);
adapters-only changes allocate one shard per seed. The contract
suites run in `contract-run`, with their result gathered by the required
`API contracts (MCP conformance, Schemathesis)` check.

Verified locally by `pnpm --filter @fyrden/ci-tools test`: selector cases,
real Turbo input traversal, parsed workflow wiring, required check names,
package-filter validation, and execution of the required gates' actual shell
scripts with success, skip, failure and cancellation results. `actionlint
.github/workflows/ci.yml` checks Actions syntax. Not yet verified on hosted
Actions: job scheduling and skipped-job propagation. Not yet measured:
runner minutes saved or changes to end-to-end CI duration.

### Measured on CI (draft PR #62)

Run [43007739558](https://github.com/nabobery/fyrden/actions/runs/43007739558),
at `a2a6662`, after the fixture split and with Turbo results saved by an
earlier run of the same pull request. API inputs were unchanged since that
run; `tools/ci` was not.

| Job | Baseline median | This run |
| --- | ---: | ---: |
| One shuffle seed | 19.7 min | 16.8, 17.5 and 20.9 min (seed 1's tests all passed; a later push cancelled its job) |
| One API coverage shard (Turbo replay) | 6.8 min | 0.4 to 0.6 min |
| Merged API coverage (from replayed reports) | | 0.4 min |
| Package tests with coverage | | 0.8 min (2.7 min with an empty cache) |
| Lint, typecheck, audit, dry-run | 48 s | 0.5 min |
| End to end | 8.3 min | 8.0 min |

The first run of the changed-scope mutation matrix found no results under the
renamed nightly key: all 14 scopes started in full and held 14 runners, which
queued required jobs. Mutation now runs at most four scopes at a time. Jobs still
waited 4 to 6 minutes for a runner while a nightly run overlapped.

### Shuffle seeds split across four jobs each

The shuffle seed was the slowest job even after the fixture split. One seed's
pass of the API's suite (278 files) now runs as four jobs, `vitest run
--shard=<n>/4` with the pass's seed. Vitest assigns files to shards by a hash
of their path before shuffling (vitest 5.0.3, `executeTests` then
`BaseSequencer.shard`), so every file runs once a pass whatever the seed.
Checked through Vitest's own sequencer: shards of 70, 70, 69 and 69 files,
278 distinct, both projects included. The adapters' suite (30 files, 62 s
measured on CI) runs whole in each pass's first shard. A pass's seed comes
from the run id, so rerunning a shard repeats its order, and each shard prints
its reproduce command. The nightly ten seeds stay whole passes, so files of
different shards still run together there.

This raises the shuffle jobs from 3 to 12. Run
[43013999125](https://github.com/nabobery/fyrden/actions/runs/43013999125)
(`b56b9d5`; a later push cancelled four of its jobs): the shards that ran to
the end took 2.5 to 5.8 minutes each, after waits of up to 4 minutes for a
runner. The fixture split alone did not show a clear gain on CI: one seed
in the run before took 20.9 minutes, two took 16.8 and 17.5. With shuffle
split, end to end (about 7 to 8 minutes) is the longest job.

### One fewer wrangler dev start in the end-to-end tests

The two checks of `local-workers.test.ts` (the web Worker's page and health
check through the API service binding; no token in the logs for a URL React
Router cannot match) now run on the web UI suite's stack, and the file is
gone. Its wait for the error log line polled every 100 ms; `WebStack`'s
`waitForLine` resolves as the output arrives. Verified locally: the web UI
suite passes (19 tests), and with the error handler made to print the raw path
the token check fails. The end-to-end run starts 22 stacks instead of 23; the
saving is one stack's start, not measured.

### End to end split in two, and two real-time waits gone

- The end-to-end files run as two jobs (`vitest --shard=<n>/2`, 11 files
  each, checked through Vitest's sequencer); each file keeps its own stack.
- `live-ui.test.ts` waited a real minute for the page's acknowledgement. The
  page's clock (Playwright's) now moves that minute on and the test waits for
  the real frame on the real socket: 62 s to 10.4 s locally. With the
  acknowledgement delay changed to two minutes, the test fails.
- `agent-workflow.test.ts` set an expiry 20 s ahead and waited for the reaper
  to delete the repository (21.7 s on CI). It now sets the expiry through MCP
  and checks it is stored and that the reaper leaves the repository before
  then (1.4 s locally); the deletion's timing is `expiry.test.ts`'s, on a
  clock it controls.
- The nightly mutation matrix runs at most six scopes at a time: all fourteen
  at once held most of the 20 concurrent jobs while pull requests waited.

### Measured on CI after the shuffle split

- Run [43015646753](https://github.com/nabobery/fyrden/actions/runs/43015646753)
  (`f71275e`, API inputs unchanged, so its coverage shards replayed): every
  required check passed 8.4 minutes after the run was created, waits for
  runners included (baseline median for a whole run: 25.1 minutes). The
  twelve shuffle shards ran 3.5 to 4.8 minutes each and were done by 7.3
  minutes; end to end, unsplit, took 8.3 minutes and finished last.
- Run [43016858979](https://github.com/nabobery/fyrden/actions/runs/43016858979)
  (`79d41fb`, which changes `biome.json`, a global Turbo input, so nothing
  replayed): required checks passed at 13.3 minutes. The two end-to-end
  shards took 5.7 and 6.8 minutes (8.3 unsplit). With about 24 jobs against
  the 20 that run at once, the median wait for a runner was 0.4 minutes but
  one API coverage shard waited 6.3, and that wait set the run's length.
  More parallel jobs now cost waiting as much as they save.

### Whole-suite shuffle passes in pull requests

Replaced by six sharded seeds; see the next section.

Changes to alarms, the outbox, jobs, concurrency or workerd test setup needed
a local `pnpm turbo run test:shuffle` (three whole passes) before merge,
because the sharded shuffle jobs never run files of different shards
together. The job `shuffle-whole` now runs three whole, shuffled passes of the
API's suite in parallel for those pull requests, and the required `shuffle`
check accepts its skip only when `detect` output `shuffle-whole=false`. Each
passing seed uploads a marker that the gate checks. The adapters' suite
already runs whole in `shuffle-run`.

The selector picks these pull requests by path (`ORDER_SENSITIVE` in
`tools/ci/src/select-ci.ts`) and by changed lines under `apps/api/src/do/`
that mention an alarm or the outbox. Paths it cannot place select the job too.
Global configuration (workflows, dependencies, migrations, Worker config)
still selects every other job but leaves whole passes to the nightly
workflow. Replayed over the 215 commits on `main` from 2026-11-23 to
2026-12-24, the rules select 66 (31%): 58 by order-sensitive paths or lines and
8 by unplaced paths (measured with a script that applies the same patterns to
each commit's diff; it assumes the API is affected for those paths). Selecting
every pull request that runs every job would have selected 105 (49%).

On a selected pull request the shuffle check waits for the longest whole pass.
Nightly passes of both suites took 25.7 to 48.6 minutes, p50 36.1 (80 passing
passes, 2026-12-17 to 24), so the required checks on those pull requests take
about that long instead of the 20-minute p50 of the week before. The job's
60-minute limit is the nightly one.

The selector misses an edit inside an alarm handler or outbox caller whose
changed lines name neither. It also leaves out dependency bumps, Vitest and
the Workers pool included, and changes to the workflow itself. The nightly
workflow covers those within a day.

### Six sharded seeds instead of whole passes

The whole passes above made a selected pull request wait about 31 minutes
(3 passing whole-pass jobs, p50 31.4, max 38.0, 2026-12-15 to 25) for the
shuffle check, against 9 to 11 minutes for a sharded seed (p50 of 415 to 425
passing jobs per shard; shard 2 is the slowest, p95 13.4). Each test file
gets its own workerd runtime and storage from the Workers pool, so the only
orders a split pass never runs are those of files in different shards. Those
pull requests now run six sharded seeds instead of three plus three whole
passes: `detect` outputs `shuffle-passes=[1,2,3,4,5,6]`, `shuffle-run` takes
its seed axis from it, and the gate expects 24 markers. Seeds 4 to 6 use the
values the whole passes used. Each file still sees six shuffled orders of its
own tests and of its shard's files; files of different shards meet in the
nightly workflow's ten whole passes against `main`.

The cost moves from 3 long jobs to 12 short ones (about 117 runner-minutes
at the shard p50s, against about 94 for the whole passes), which compete for
the 20 concurrent jobs. On draft PR #395, which selects six seeds, they
waited a median 7.8 minutes for a runner (at most 12.8) and ran 7.7 to 12.8
minutes; see "Measured on CI (draft PR #395)" below.

### API shards balanced by recorded time

Vitest's `--shard` assigns files by a hash of their path. Both of the slowest
files landed in shard 2, the slowest coverage shard on most runs. The API's
config now adds a plugin (`apps/api/test/setup/balanced-shards.ts`) that keeps
the sequencer Vitest chose, so seeded file shuffles are unchanged, and
replaces only its split. Files go heaviest first into the lightest shard by
`apps/api/test/shard-weights.json`: seconds a file took under coverage on CI
(setup, collection and tests), the median over runs. A file the record lacks
weighs the record's median. The coverage and shuffle shards use the same
split.

The record is committed, not written by CI. Refresh it from recent runs'
blob reports:

```sh
gh run download <run> -p 'api-blob-*' -D <dir>   # one or more runs
node tools/ci/src/api-shard-weights.ts <dir>... > apps/api/test/shard-weights.json
```

The first record comes from 8 coverage runs (2026-12-15 to 24). By it, the
hash split gives shards of 2136, 2491, 2244 and 2426 seconds of file time, and
the balanced split 2321, 2330, 2321 and 2325. At about three files at once per
shard, the slowest shard should end about 55 seconds sooner. `check` now also
lists the suite's files and fails unless the merged report has each exactly
once. A test in `tools/ci` runs Vitest with the plugin on a fixture: the
split follows the weights, every file runs once, and seeds still reorder
the files.

On draft PR #395 (one run) the shards' file time was 2280, 1675, 1913 and
2490 seconds, against the record's 2321 to 2330: a file's time varies more
from run to run than the split can even out. `push.pack-count-cap.test.ts`
took 178 s against its recorded 107. The record still lists
`runner.logs.viewers.test.ts` at 261 s, from before the parser change; it
took 199 s on that run. Refresh the record after a few runs on `main`.

### API coverage merged inside `check`

The `api-coverage` job merged the four shards' blob reports and coverage.
It needed a runner after the last shard ended: a median 7 seconds, but
11.0 minutes at p95 (139 pull request runs, 2026-12-15 to 25), all of it on
the required check's path. `check` now downloads the reports, fails unless
all four are present, and merges them itself, after its gate on every other
job.

### The scripted runner test once, and the nightly matrices capped

`tools/ci/runner/raw-live-logs.test.ts` drives the runner protocol from a
scripted runner, not a release binary, so the runner job's 5.4.1 step leaves
it out and the 6.0.0 step runs it. The nightly workflow is scheduled at 03:17
UTC but GitHub started it between 09:05 and 10:26 UTC, while pull requests
run. Its `shuffle` (10 jobs), `api-seeded` and `interop` matrices now run at
most 4, 2 and 2 jobs at a time, so it holds fewer of the 20 runners; the
nightly run takes longer in exchange.

### Stored log text read in runs

A live viewer reads a log chunk again from its start for each window, so the
near-limit viewer test (a 24 MiB chunk of `\u0001` escapes) parses the chunk
about 26 times. `readLogLines` passed each byte through the parser's state
machine. It now consumes runs of plain ASCII and whole `\uXXXX` escapes in one
loop and leaves the rest, and any escape split across reads, to the
byte-at-a-time path. One 24 MiB read in Node took 311 ms before and 95 ms
after; under Istanbul, 778 and 210 ms (3 runs each). The test under coverage
took a median 105.4 s on CI before (8 runs, 97.5 to 160.3) and 67.8 s on
draft PR #395 (one run); locally, 28.0 to 28.7 s before and 9.3 s after.

### Measured on CI (draft PR #395)

Run [51745008174](https://github.com/nabobery/fyrden/actions/runs/51745008174)
(`16a338c`) changes the API's test setup, so it selected every job and six
shuffle seeds: 43 jobs. One run, so these are a sample, not a median:

| | Before (139 runs, 2026-12-15 to 25) | Draft PR #395 |
|---|---|---|
| `check` finished | p50 20.2 min | 17.1 min |
| Slowest API coverage shard | p50 14.5 min (p25 10.8, p75 17.0; 103 runs) | 15.9 min |
| Coverage shards' wait for a runner | | 0.1 min each |
| `shuffle`, order-sensitive change | a whole-pass job alone ran 31.4 min p50 (3 jobs) | finished at 24.8 min |
| Shuffle jobs' wait for a runner | | median 7.8, max 12.8 min |

The shuffle check was the last to finish. Its 24 jobs started after the
coverage shards and queued behind them for the 20 runners.

### Where an API test file's setup time goes (measured, not changed)

Each API test file starts its own workerd runtime, and its setup files took
a median 12.4 s a file on CI coverage shards (8 runs, 2026-12-15 to 24),
about 6,000 s of the 9,300 s a run's files spend. Run
[51736896343](https://github.com/nabobery/fyrden/actions/runs/51736896343)
(branch `measure/api-setup-cost`, one hosted job per mode) timed 40 empty
test files under different sets of setup files. Without coverage, one run of
each set (40 files each; the full set run twice gave 420.4 s and 418.6 s):

| Setup files | Setup, sum | Median a file | Job wall |
|---|---|---|---|
| all six | 420.4 s | 10.2 s | 168 s |
| none | 0 | 0 | 23 s |
| migrations only | 273.0 s | 6.5 s | 116 s |
| live-memo only | 193.5 s | 4.6 s | 88 s |
| all but live-memo | 421.9 s | 10.3 s | 168 s |
| all but migrations | 311.5 s | 7.6 s | 131 s |

Leaving out `live-memo.ts` (and the source modules it imports) saves
nothing, because the other setup files load the same modules; applying the
D1 migrations costs about 2.7 s a file once the rest is loaded. The rest is
likely the module loading each fresh runtime repeats (not measured apart). Forty real test files
with every setup file took 421.2 s of setup, and 416.0 s without
`live-memo.ts`. The coverage job's two runs of the full set gave 378.9 s and
578.0 s, too far apart to use.

### D1 migrations applied in one batch

`applyD1Migrations` (`@cloudflare/vitest-plugin` 1.4.12) sends one D1 batch
per migration, 96 batches for each API test file.
`apps/api/test/setup/apply-migrations.ts` now calls `applyMigrations`
(`apps/api/test/helpers/migrations.ts`). It applies the same statements and writes the
same `d1_migrations` log, in one batch for each database.
`apps/api/test/migrations.test.ts` applies the plugin's function to two empty databases.
It then checks that the schema, every table's rows, and the migration log's
names and order match the databases the setup migrated. Three seeded values
come from `randomblob()` or `unixepoch()`, so the test compares them by type
only. It also checks that the reference databases start empty and that the plugin
logged every migration. It fails if the setup skips the last migration or
skips the log rows, or if the reference database is migrated beforehand.

Locally, 20 empty test files on 4 workers, with only the migrations as setup
(two runs of each):

| Migrations applied by | Setup, sum | A file | Wall |
|---|---|---|---|
| `applyD1Migrations` | 118.8 s, 117.9 s | 5.9 s | 39 s |
| `applyMigrations` | 1.8 s, 1.8 s | 0.09 s | 8–9 s |
| no migrations | 0 | 0 | 8–9 s |

On CI, run
[51764601759](https://github.com/nabobery/fyrden/actions/runs/51764601759)
and [51770133046](https://github.com/nabobery/fyrden/actions/runs/51770133046)
(draft PR #396) against run
[51745008174](https://github.com/nabobery/fyrden/actions/runs/51745008174)
(draft PR #395, one run), from the coverage shards' blob reports:

| | #395 run | #396, first run | #396, second run |
|---|---|---|---|
| Setup, sum | 5,274 s (449 files) | 4,643 s (450 files) | 4,488 s (450 files) |
| Setup, median a file | 11.2 s | 9.6 s | 9.35 s |
| Same file, minus #395 | | median −1.18 s (p25 −3.05, p75 +0.29) | median −1.82 s (p25 −3.54, p75 +0.14) |

320 and 331 of the 449 files set up faster. The saving is a little over half
the 2.7 s the setup measurement predicted. The baseline is one run; earlier
coverage runs had a median 12.4 s of setup a file (8 runs). Shard wall times are not
comparable: in the first #396 run one coverage shard waited 17 minutes for a
runner.

## Candidate next steps

- Measure the active job selection on hosted pull requests, including a
  documentation-only change and an adapters-test-only change.
- Measure Vitest's worker count on the 4-vCPU runners (its default there is
  3) for the shuffle shards.
- `fsModuleCache` (vitest 5.0.3) was tried on three API files, one run each:
  34.9 s without it and 33.6 s warm; with coverage, 41.7 s and 36.1 s warm,
  and a 65 MB cache. Not adopted: no gain for shuffle runs, and coverage runs
  that Turbo cannot replay would pay the restore.
- `browseFixtures` (2.06 MiB, measured) is the next largest fixture every API
  file receives. Six files read it.
