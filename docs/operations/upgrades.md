# Upgrading a deployment

Each Fyrden release has a number, `FYRDEN_RELEASE` in
`packages/api-contract/src/release.ts`. `fyrden-api` reports the release it
runs on `GET /healthz`, as `release`, whether it answers 200 (healthy), 503
(degraded) or 429 (health checks rate limited), and next to it the id of
the Worker version that answered, as `versionId` (from Cloudflare's
[version metadata binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/version-metadata/)).
`fyrden-web`'s `/healthz` reports neither. An API deployed before
releases were numbered reports none. That counts as release 0 only when the
rest of the answer is the API's health report with a read model protocol
(`readModel`, which the API's source has reported since 2026-11-01). `upgrade` refuses an older report: see
[First install](#first-install).

Release N is the commit tagged `release-N` in this repository (`release-1`
is the first; until it is tagged, no release has a tag). Releases are
installed one at a time: to go from release N to release N+2, install N+1
first, then N+2. Each release may change the databases, the
Durable Objects and the messages the Workers exchange on the assumption
that the release before it is what is running.

Wait at least 5 minutes after one upgrade finishes before starting the next
(N to N+1, then N+1 to N+2). The Workers and Durable Objects of the two
releases can run side by side for up to that long: by default, "Durable
Objects defer code updates for up to 300 seconds (5 minutes)"
([Cloudflare](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/)),
so a Worker of the new release may call an object still running the release
before. Deploy again within that window and an object can miss a release:
"If you deploy multiple versions before an object hibernates, it might skip
intermediate versions and use the latest version when it wakes"
([Cloudflare](https://developers.cloudflare.com/durable-objects/platform/known-issues/#code-updates)).
`fyrden deploy` uses wrangler's default code update mode.

## Event envelope format

The events queue carries each repository's or account's domain events in
envelopes, and each envelope names its format in `v`. Releases from this
one on write format 1. They read format 1, and read an envelope that names
no format as format 1: one written before formats were numbered, still
queued or retried, sent by a Durable Object that has not taken the new
code yet, or kept by the events dead-letter queue and replayed (it keeps a body for
up to 14 days, `FAILED_POLICY.keepMs` in
`apps/api/src/queues/events-dlq.ts`, Proposed). An envelope of any other
format is refused before its events are validated or applied, and keeps
none of the invocation's calls. The consumer retries it, and after its 10
retries (`max_retries` of the `fyrden-events` consumer in
`apps/api/wrangler.jsonc`, Proposed) the dead-letter queue keeps it as
`malformed`, with a reason that includes `unsupported_format`: a
repository's asks for its search repair, and none is replayed.

If you roll `fyrden-api` back past this change in the dashboard or with
`wrangler rollback`, the older consumer rejects envelopes with `v: 1` and
requests a retry. This affects envelopes already queued or awaiting retry
and those sent by Durable Objects still running the newer code for up to
5 minutes. Restore the newer consumer while retries remain so it can
process these envelopes on a later attempt.

If the older consumer exhausts the retries, the envelope goes to the
dead-letter queue. The older dead-letter consumer records it as
`malformed`, which prevents replay even for an account. For a repository,
it requests a search repair. That repair rebuilds search projections
but does not deliver webhooks, notifications or feed updates.

## `fyrden upgrade`

Before deploying an upgrade, replace any short `FYRDEN_BOOTSTRAP_SECRET` in
your environment or CI with a randomly generated value of at least 32 UTF-8
bytes, or unset it if your workflow allows. The CLI validates every supplied
preset even when the Worker already has a bootstrap secret. Changing the
preset does not replace that stored secret.

Run it from the checkout of the release you are installing, with the same
deploy flags you deploy with. For release N:

```sh
git fetch --tags origin
git checkout --detach refs/tags/release-N          # e.g. release-1, then release-2
pnpm install --frozen-lockfile
API_URL='https://fyrden-api.example.workers.dev'   # your fyrden-api origin
node packages/cli/src/index.ts upgrade --url "$API_URL" --check --plan free
node packages/cli/src/index.ts upgrade --url "$API_URL" --plan free
```

Until `release-1` is tagged there is no tag to check out: run the same
commands from an up-to-date `main` checkout instead (`git checkout main`,
`git pull --ff-only origin main`, then `pnpm install --frozen-lockfile`).
Once release tags exist, install from the tag.

Install the dependencies after every checkout: the CLI runs the wrangler
installed in this checkout's `node_modules` (`nodeWranglerRunner` in
`packages/cli/src/wrangler.ts`), so the previous checkout's install would
deploy with its pinned wrangler.

Add every other flag your deployment uses (email, CI, live, discretionary)
to both commands, exactly as you give them to `fyrden deploy`. The check
validates the same flags: some are accepted only with `--plan free`.

The command runs the CLI from this checkout, so run it only from a checkout
you trust.

`--url` is `fyrden-api`'s production origin: the `workers.dev` URL `deploy`
printed, or a custom domain routed to it. It is not `fyrden-web`'s URL, a
preview URL or an address that redirects. The command refuses an
origin with a path, query or credentials.

Before any deploy step, `upgrade`:

1. reads this checkout's release from `release.ts` as text, without
   importing it, and refuses a wrangler environment chosen with
   `CLOUDFLARE_ENV`, a web build pointed at another config with
   `CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH`, and another Worker name set with
   `WRANGLER_CI_OVERRIDE_NAME` (in the shell, or in any `.env*` file at the
   checkout's root, `apps/api` or `apps/web`, which wrangler and the web
   build read), so the upgrade installs the Workers of the committed configs
   it checked;
2. resolves the Cloudflare account as `deploy` does (`CLOUDFLARE_ACCOUNT_ID`,
   or the login's only account) and checks both Workers' configs name no other
   account;
3. asks wrangler which versions of `fyrden-api` serve traffic, and refuses
   unless exactly one serves all of it. During a gradual deployment `/healthz`
   answers from either version, so the release it reports is not reliable;
4. reads `release` and `versionId` from `/healthz` at `--url`. It refuses a
   redirect, an answer that is not `fyrden-api`'s health report, an answer
   Cloudflare's cache served (`cf-cache-status` `HIT`, `STALE`, `UPDATING` or
   `REVALIDATED`), and a `versionId` that is not a Worker version id (a
   UUID);
5. refuses unless `versionId` is the version wrangler named in step 3. See
   [Deployment still spreading](#deployment-still-spreading). A report
   without `versionId`, from a release before it was added, skips this
   step.

Then it decides:

| The API serves | This checkout is | `upgrade` |
|---|---|---|
| N | N+1 | deploys (`fyrden deploy` with the flags given) |
| N | N | deploys again, finishing an interrupted run (resume) |
| N | N+2 or later | refuses: install N+1 first |
| N | earlier than N | refuses: no downgrades |

`fyrden-web` reports no release of its own: its `/healthz` relays the API's
report. `upgrade` prints its release as unknown, and redeploys it with the API.

With `--check`, `upgrade` prints the release deployed, the target and its
decision, then stops. It only runs `wrangler whoami` and
`wrangler deployments status`, reads no secrets file and calls no email
provider. It checks the release order and the account. The deployment step
validates the bootstrap preset, so a short preset can still stop an upgrade
after a successful `--check`.

Exit codes: 0 when the check passed, the deploy finished or help was printed, 1 when the upgrade
is refused or a deploy step fails, 2 for a usage error.

### Retrying

A deploy interrupted after `fyrden-api` went out (the web build failed, the
network dropped) leaves the API on the new release. Run the same `upgrade`
again: the releases are equal, so it resumes and finishes. D1 migrations
already applied are skipped.

Use the same checkout, account, `--url` and deploy flags each time. The
flags are not remembered: a flag left out goes back to `deploy`'s default.
A retry without `--plan free` deploys as Paid, one without the email flags
turns email off, and one without `--ci-runners` turns CI runners on for Paid
and off for Free. Keep the checkout unchanged while `upgrade` runs: it
refuses to deploy if `release.ts` changed after the check.

### First install

`upgrade` refuses when `fyrden-api` has no deployment. Install with
`fyrden deploy`.

An API deployed before 2026-11-01 sends no health report `upgrade`
recognizes, so `upgrade` refuses it. Bring it up to date with
`fyrden deploy` first.

### Deployments from before release tags

A deployment made from `main` after releases were numbered and before
`release-1` was tagged reports release 1: every such commit names
`FYRDEN_RELEASE = 1`. Until `release-1` is tagged, upgrade it from an
up-to-date `main` checkout (see [`fyrden upgrade`](#fyrden-upgrade)).
`release-1` is the `main` head when it is tagged (see
[For contributors](#for-contributors)), so it contains every such commit.
Read the deployed commit with `fyrden doctor`
(`node packages/cli/src/index.ts doctor`): it prints the `FYRDEN_COMMIT`
that `fyrden deploy` recorded on `fyrden-api` (`deployedCommit` in
`packages/cli/src/commands/doctor.ts`). Go on only when it prints
`ok   fyrden-api runs commit <sha>`. Doctor warns instead when the deploy
came from a working tree with uncommitted changes (recorded as
`<sha>-dirty`, `commitLabel` in `packages/cli/src/source.ts`) or from outside
a git checkout (`unknown`), and says so when the Worker records no commit.
In any of those cases the ancestry check below cannot vouch for the code, and
resuming onto `release-1` is not supported. Doctor prints no commit line
when it cannot read `fyrden-api`'s secrets; fix that and run it again. If
`<sha>` is an ancestor of `release-1`
(`git merge-base --is-ancestor <sha> refs/tags/release-1`), run
`upgrade` from `release-1` first: the releases are equal, so it resumes
(`upgradeVerdict` in `packages/cli/src/commands/upgrade.ts`) and deploys
`release-1`. The deploy applies the D1 migrations the deployment lacks
(`wrangler d1 migrations apply` in `packages/cli/src/commands/deploy.ts`,
checked against the expected schema by `packages/cli/src/d1-schema.ts`),
and each Durable Object applies the schema migrations it lacks when it next
starts on `release-1`'s code (the `MigratingDO` constructor in
`apps/api/src/do/base/MigratingDO.ts` runs `applyDoMigrations` from
`packages/adapters-cloudflare/src/migrations/runner.ts`). From then on,
install `release-2` and later in order. A deployed commit that is not an
ancestor of `release-1` (another branch or fork) may hold migrations or
schemas `release-1` lacks; resuming onto `release-1` from it is not
supported. A deployment from before releases were numbered reports none:
`upgrade` takes release 1 as an upgrade from release 0, or refuses it as
described in [First install](#first-install).

Never deploy an older release over a newer deployment. A deployment from a
commit after `release-1` that still names release 1 has the D1 migrations,
Durable Object schemas and envelope format of `release-1` (CI refuses a
change to them without the next release number, see
[For contributors](#for-contributors)), but its events can carry fields
`release-1` does not know. `release-1`'s consumer rejects them: the envelope
and event schemas refuse unknown keys (`z.strictObject` in
`packages/domain/src/events/envelope.ts`) whatever `ENVELOPE_FORMAT` says.
The consumer retries such an envelope (`message.retry` in
`apps/api/src/queues/events-consumer.ts`), then the `fyrden-events-dlq`
dead-letter queue takes it (`max_retries` and `dead_letter_queue` in
`apps/api/wrangler.jsonc`), and the dead-letter consumer records it as
`malformed` (`apps/api/src/queues/events-dlq.ts`); a repository's asks for
its search repair. Upgrade forward instead, to a release that contains the
deployed commit.

### Traffic split

`upgrade` refuses while `fyrden-api`'s deployment holds more than one
version: a gradual deployment, or a second version kept at 0%, which still
answers requests that override to it
([Cloudflare](https://developers.cloudflare.com/workers/versions-and-deployments/version-overrides/)).
Finish or roll back that deployment in the dashboard or with
`wrangler versions deploy`, so one version has 100% and no other is listed,
then rerun.

### Deployment still spreading

A deployment change, a rollback included, takes time to reach every
Cloudflare location, and until it does, locations can use different
versions ([Cloudflare](https://developers.cloudflare.com/workers/versions-and-deployments/#default-behavior);
how long is unverified: no bound checked). An edge can still answer
`/healthz` from the version before. After a rollback from
release N to N-1, wrangler already names N-1 while `/healthz` can still
report N, and a checkout of N+1 would look one release ahead. `upgrade`
refuses when the version that answered `/healthz` is not the one wrangler
names. After a recent deploy or rollback, the deployment may not have
reached every location yet: wait a few minutes and rerun. If the refusal
persists, check that `--url` is this account's `fyrden-api`, and the account.

## What `/healthz` costs

Each request takes a token from the health check's rate limit. One the limit
admits also runs the API's health probe: a value written to a Durable Object
and an R2 object put and deleted. A 429 answer skips the probe. Refusals
before the request (a wrangler environment, split traffic, no deployment)
make none. A refused upgrade or a `--check` that reached `/healthz` made
those writes, but changed no deployment.

## Caches

`/healthz` answers with `Cache-Control: no-store`. A cache rule on a custom
domain can still cache it (unverified: depends on the rule's edge TTL
setting). Exclude `/healthz` from every cache rule, and from any other cache
in front of the origin. `upgrade` refuses an answer Cloudflare marks as
served from its cache, and any answer with an `Age` header, which a cache
sends with a stored answer. A cache that sends neither is not detected.

## Not checked yet

- **Plain `fyrden deploy`** checks no release order. Use `upgrade` to move
  between releases.
- **The URL and the account.** `upgrade` checks the account's `fyrden-api`
  for split traffic but reads the release from `--url`. Only a report that
  names its `versionId` ties `--url` to that account's live version; with
  an older report, `upgrade` cannot tell whether `--url` belongs to that
  account.
- **Draining.** Events already queued by the release before are not waited
  for, and `upgrade` does not compare the [envelope formats](#event-envelope-format)
  the two releases read and write. Every release so far reads what the one
  before it writes, so nothing queued needs draining yet.
- **A version that does not name itself.** An API from before `versionId`
  was added reports only its release, so when such a version answers,
  `upgrade` cannot tell whether a stale edge answered. That happens after a
  rollback to such a release, and also right after the first deployment of
  a version that names itself, while some locations still run the one
  before. In both cases wait a few minutes and rerun `--check` before
  upgrading.
- **The id's form.** That the binding's version id and the `version_id`
  `wrangler deployments status` prints are the same string for the same
  version is unverified against a live account (both are documented as the
  version's id). `upgrade` compares them ignoring case.
- **The wait between upgrades.** `upgrade` does not check when the release
  before went out. Wait the 5 minutes yourself.
- **Another deploy at the same time.** Run one deploy or upgrade per
  deployment at a time.

## For contributors

A release increments `FYRDEN_RELEASE` by one and changes nothing else in
`release.ts`: `upgrade` reads that one line as text and refuses any other
form. Once the release's commit is on `main`, tag it `release-N`, with N its
`FYRDEN_RELEASE`, and push the tag. Tag `release-1` on the `main` head, so
it contains every D1 migration, Durable Object schema and envelope format
change already deployed from `main`.

Pushing a tag does not rerun pull request checks (CI runs on
`pull_request`, pushes to `main` and `workflow_dispatch`, and the job only
on `pull_request`: the `on:` block and the job's `if:` in
`.github/workflows/ci.yml`), so a pull request that passed
`Released migrations unchanged` before the tag could merge a schema change
without the bump. Cut a release in this order:

1. Pause merges to `main`.
2. Tag the release's commit and push the tag:

   ```sh
   git tag release-N <commit>
   git push origin release-N
   ```

3. Start a fresh CI run on every open pull request: push to it, or update
   its branch with `main`. Do not rerun an old run: a rerun uses the commit
   and workflow file of the run it repeats
   ([GitHub](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)),
   so a run from before this check existed still skips it.
4. Before merging a pull request again, open its run for the current head and
   check that this step ran:
   `A schema change since the latest release tag bumps FYRDEN_RELEASE`. It
   must print
   `Release bump: FYRDEN_RELEASE is <n> at <head>; latest tag release-N, ...`
   (`tools/ci/src/check-release-bump.ts`). A run that prints
   `no release-<N> tag yet` did not see the tag.
5. Resume merges.

CI's `Released migrations unchanged` job runs
`tools/ci/src/check-release-bump.ts` on every pull request. It takes the
`release-N` tag with the highest N (compared as numbers) and fails when the
tag's commit does not name release N, or when the pull request names a
release above N+1. Since it left that tag (`release-N...head`), a pull request
that

- adds, changes or deletes a D1 migration (`apps/api/migrations/<database>/*.sql`;
  the `<database>.expected.sql` snapshots are not counted),
- changes a Durable Object schema (any file in `apps/api/src/do/schema/`), or
- changes the value of `ENVELOPE_FORMAT` in
  `packages/domain/src/events/envelope.ts`

must set `FYRDEN_RELEASE` to N+1. The changes that follow, until N+1 is
tagged, belong to that same release. Before the first tag exists the check
prints that there is nothing to compare with and passes. It does not judge
other changes to what one release sends another, such as a new field in the
events an envelope carries.
