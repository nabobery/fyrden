# Self-hosted runners

An organization's Actions jobs run on machines you bring, with the stock
[gitea/runner](https://gitea.com/gitea/runner), v6.0.0 or v5.4.1. Forks of it are untested.
The numbers (rates, sizes, the Free fleet) are in [limits](../operations/limits.md) under "CI runners"
and "CI capacity".

What this page says of the runner itself was verified by inspecting its source at v6.0.0 and v5.4.1,
linked where it is said; none of those statements was checked by running it unless noted.

## Register a runner

Only an organization's owners register runners, choose what they run and delete them. A repository's
administrators cannot, and a user account has no runners. An agent acting for an owner that granted it
`self_hosted_runners:read` may list and read them, and change nothing.

1. Open the organization's settings, then Runners, then New runner. Choose which jobs the runner takes
   (below) and create the token. It registers one runner, within the hour.
2. On the machine, save the [configuration](#runner-configuration) below as `config.yaml`. The runner
   reads no configuration it is not given
   ([v6.0.0](https://gitea.com/gitea/runner/src/tag/v6.0.0/internal/app/cmd/cmd.go),
   [v5.4.1](https://gitea.com/gitea/runner/src/tag/v5.4.1/internal/app/cmd/cmd.go)).
3. Run the command the page shows, with your labels, then start the runner with that configuration:

   ```sh
   gitea-runner register --config config.yaml --no-interactive --instance https://forge.example \
     --token TOKEN --ephemeral --labels ubuntu-latest:docker://docker.gitea.com/runner-images:ubuntu-latest
   gitea-runner daemon --config config.yaml
   ```

   Leave out `--ephemeral` for a long-lived runner. A token that allows fork pull requests registers
   only an ephemeral runner; a Register without the flag is refused and does not spend the token.

The same is available as `POST /orgs/{org}/actions/runners/registration-token`.

An ephemeral runner takes one job. Its daemon exits after it (measured with both versions), and the server gives its credential no
other job, whatever else asks with it. For a steady supply, have something else start a machine,
register it and throw it away. An ephemeral runner registered again on the same machine is a new
runner, not a new machine.

## Which jobs a runner takes

The server decides, for each job, from the runner's access. Labels (`runs-on`) only narrow the choice:
a workflow picks its own labels, so they protect nothing.

| Job | Private or internal repository | Public repository |
|---|---|---|
| `push`, `schedule`, `workflow_dispatch`, a pull request from the same repository | any runner | `allows_public` |
| A pull request from a fork: `pull_request` and `pull_request_target` | `allows_forks` | `allows_forks` and `allows_public` |

| Field | Default | What it does |
|---|---|---|
| `repository_access` | `all` | `all` of the organization's repositories, or `selected` ones (100 at most) |
| `allows_public` | off | takes public repositories' jobs |
| `allows_forks` | off | takes fork pull requests' jobs; ephemeral runners only |

A fork's run that needs a maintainer's approval still needs it: approval and access are separate.
`pull_request_target` needs `allows_forks` too. It runs the base repository's workflow with its
secrets, and such a workflow may check out and run the fork's code.

Change access on the runner's page, or with
`PATCH /orgs/{org}/actions/runners/{runner_id}/access`. What it changes, and when:

- **Narrowing** applies at the next claim, and whenever a job is offered to the runner again. An
  assignment that already passed that check may still be delivered. If it was recorded but the runner
  never received it, the job is not given to another runner: unless access is widened again and the
  runner asks for it, or another timeout or a cancellation ends it first, it fails at its heartbeat
  deadline, normally about ten minutes after the assignment. Running jobs continue: to end one,
  force-cancel its run (an ordinary cancellation lets jobs with `if: always()` run), or stop the machine.
- **Widening** lets the runner take jobs already offered at once. A job that waited because no runner
  could take it is checked again at once, within limits: registering a runner, or widening its access,
  wakes up to 8 of the runs it may now take, the longest waiting first, from a bounded number of the
  account's waiting runs ([limits](../operations/limits.md), CI runners). A run it does not wake (more
  were waiting, or the wake failed) is checked again within five minutes. Either way the job is offered once its
  account's CI minutes and, on Free, the daily allowance let it be reserved.
- **A repository transferred** to another account leaves every runner's list and every unused token's.
  Moved back, it is not listed again.
- **A repository made public:** later claims and re-offers of its jobs need `allows_public`.

Every change, registration and deletion is in the audit log.

## Public repositories and forks

Job code can do anything the job's container can, and often anything the machine can (next section).
Plan for that:

- **Use a fresh machine for every ephemeral runner.** The server sees a registration, not a machine. A
  reused machine can carry images, volumes, caches and anything a job left running into the next,
  trusted, job.
- **Keep runners that take public or fork jobs away from everything else:** their own machines, a
  network with no route to internal services or to a cloud provider's metadata address, and no
  credentials on disk.
- **Avoid `allows_public` on a long-lived runner that also takes private jobs.** Only people who can
  write to the public repository start its jobs, but those jobs may run unpinned actions, new versions
  of dependencies, or text anyone can submit (a title, a comment). A compromised long-lived runner
  stays compromised for the private job it takes next. Prefer an ephemeral runner, or a runner limited
  to the public repositories (`selected`). GitHub's advice is stronger: self-hosted runners "should
  almost never be used for public repositories"
  ([secure use](https://docs.github.com/en/actions/reference/security/secure-use)).
- **Share a runner only between repositories with the same read access, or give each job fresh
  storage.** The runner keeps downloaded actions on disk by clone URL and ref, and reuses an intact
  copy of a full commit without fetching or checking access again (`fetchAction` in
  [`fetch_action.go`](https://gitea.com/gitea/runner/src/tag/v6.0.0/act/common/git/fetch_action.go),
  called from
  [`step_action_remote.go`](https://gitea.com/gitea/runner/src/tag/v6.0.0/act/runner/step_action_remote.go);
  verified at v6.0.0). A job can then read an action another repository's job downloaded.

## Runner configuration

Set these in the runner's `config.yaml` on every runner that takes public or fork jobs, and preferably
on all of them.

```yaml
runner:
  capacity: 1
cache:
  enabled: false
container:
  docker_host: "-"
  privileged: false
  valid_volumes: []
  network: ""
```

| Setting | Why |
|---|---|
| `container.docker_host: "-"` | Left empty, the runner mounts the host's Docker socket into job containers, whatever `valid_volumes` says (`containerDaemonSocket` and `validVolumes` in `run_context.go`: [v6.0.0](https://gitea.com/gitea/runner/src/tag/v6.0.0/act/runner/run_context.go), [v5.4.1](https://gitea.com/gitea/runner/src/tag/v5.4.1/act/runner/run_context.go)). A job that reaches the socket controls the machine and can read the runner's credential |
| `container.privileged: false` | The default ([example configuration](https://gitea.com/gitea/runner/src/tag/v6.0.0/internal/pkg/config/config.example.yaml), for this and the rows below). Privileged containers are not isolated from the host |
| `container.valid_volumes: []` | The default. Mounts a workflow asks for are refused, but for those the runner makes itself and any in `container.volumes` |
| `container.network: ""` | The default. Each job gets its own Docker network, which `services:` need; a shared network lets one job reach another |
| `cache.enabled: false` | A shared cache is a path from a fork's job to a later, trusted one. Or run one cache per level of trust, and never share it between runners that take fork jobs and runners that don't |
| `runner.capacity: 1` | The default. Jobs at the same time on one machine share its Docker daemon |

With the cache off nothing is restored or saved, and a job that sets `fail-on-cache-miss` still
passes: `actions/cache` returns before reading that input when the cache service is unavailable
(`restoreImpl` in
[`src/restoreImpl.ts`](https://github.com/actions/cache/blob/55cc8345863c7cc4c66a329aec7e433d2d1c52a9/src/restoreImpl.ts),
verified at v6.1.0). Check for the files a step needs instead.

### Labels, `services:` and `container:`

- A `docker://` label runs the job in that image. A `host` label runs it on the machine itself, with
  the runner's own rights: never use one for public or fork jobs.
- A job on a `host` label starts no `services:` containers, and reports no error
  (`startHostEnvironment` in `run_context.go`, linked above; not checked by running it). A job with
  `container:` is a Docker job whatever the label.
- The server sees only the label's name, not how the runner runs it, so it cannot check any of this.

## Artifacts

Jobs can use the stock `actions/upload-artifact` and `actions/download-artifact`. Each job gets a
runtime token for the artifact service, which the runner hands its steps as `ACTIONS_RUNTIME_TOKEN`.
The numbers (sizes, retention, Free's pools and storage) are in [limits](../operations/limits.md)
under "CI artifacts".

- **Pinned pairs.** Upload v4.6.2 with download v4.3.0, and upload v7.0.2 with download v8.0.2, each
  pinned by commit, upload and download a small file and 45 MiB of random bytes unchanged on both
  pinned runners over `http` (measured: `tools/ci/runner/runner.test.ts`). Other versions are
  untested. Through the runner's proxy to an `https` instance, unverified.
- **Keep `patch_actions` on.** It is the runner's default. With `runner.patch_actions: false` the
  stock actions refuse to run against any host but GitHub's, and the step fails with
  `GHESNotSupportedError` (measured, same test).
- **Raw artifacts need download v8.** An upload with `archive: false` (v7) is kept and served with its
  own type and name (measured, same test, with v7.0.2 and v8.0.2). download-artifact v4.3.0 unzips
  everything it fetches (unverified here: not run by this repository's tests), so use a v8 download for
  such a file. An artifact whose type is a ZIP type, a raw `.zip` file included,
  is served as a ZIP and extracted.
- **Free deployments** take no artifact uploads until the operator sets `FYRDEN_CI_ARTIFACTS_ON_FREE`
  to `1`. Until then an upload step fails with "artifact uploads are not enabled on this deployment",
  while existing artifacts can still be listed, downloaded and deleted.
- **Expiry.** An artifact past its retention is refused at once by every download path, but its bytes
  stay in storage, and on Free count toward the storage cap, until it is deleted or its run is retired.
- **Web origin.** A deployment that serves the web and the API on one origin forwards only
  `/twirp/github.actions.results.api.v1.ArtifactService/` to the API. An account named `twirp` keeps
  its pages, except those of a repository it names `github.actions.results.api.v1.ArtifactService`:
  that path is the service's. Its git and API paths are not affected.

## Action references

A step's `uses:` takes `owner/repo[/path]@ref`, `./path` in the job's workspace, or `docker://image`.

> **Share a runner only between repositories with the same read access.** A runner keeps the actions
> it downloads in one directory for all its jobs, and reuses a cached full commit without asking
> Fyrden (`fetchAction` in
> [`fetch_action.go`](https://gitea.com/gitea/runner/src/tag/v6.0.0/act/common/git/fetch_action.go),
> verified at v6.0.0 and v5.4.1). Fyrden decides which runner gets a job, but it cannot see the
> runner's disk, or the references composite actions make inside themselves. Any job on a runner can
> read what another job on it downloaded.

### Where a short form resolves

Where the deployment resolves actions on this forge (`FYRDEN_CI_FORGE_ACTIONS`, on by default; see
[limits](../operations/limits.md)), `owner/repo@ref` whose owner is the run's own account resolves to a
repository of that account on this forge when the run's repository may read its actions:

- the run's own repository, whatever its setting; or
- a repository that shares its actions with the account: `organization` for an organization's
  repository, `user` for a user's, set with `PUT /repos/{owner}/{repo}/actions/permissions/access`.
  The default is `none`, and a transfer sets it back to `none`.

Any other short form, including every other account's, goes to the runner's default action host
(github.com unless the runner's configuration names a mirror). Another account's repository on this
forge is never used by short form. Nor is a repository through an old path that a rename or transfer
left behind.

The runner fetches a forge action from the address it registered with, using the job's token
(`withInstanceAuth` in
[`reusable_workflow.go`](https://gitea.com/gitea/runner/src/tag/v6.0.0/act/runner/reusable_workflow.go),
verified at v6.0.0 and v5.4.1). The token may read the job's forge action repositories, over git only,
for the job's lifetime, whatever the workflow's `permissions:` and whatever the triggering actor may
read. The workflow's steps can read that token too. GitHub instead downloads private actions with a
credential that steps never see.

### Bindings

While new bindings are on, the first offer of a trusted run's job that uses a pair under the run's own
account handle binds the pair for that repository: to the repository on this forge it resolved to, or
to github.com. A job binds an unbound pair only when its current reservation priced it, so a job
reserved while new bindings were off sends such pairs to github.com and binds nothing (a later
reservation of the same job may price them). A pair already bound is decided by its binding, and fails
if it is bound to this forge but unpriced. Later runs of the repository follow the binding. A local repository created or shared later with the same name does not change a pair
already bound to github.com, and other repositories' bindings never affect it. Share an action
repository before workflows use it.

`FYRDEN_CI_FORGE_ACTIONS=off` stops new bindings only. A pair already bound to this forge stays bound,
and still resolves here or fails, until a repository administrator clears the binding. To keep every
short form on github.com through the upgrade that turns resolution on, set it `off` in
`apps/api/wrangler.jsonc` before deploying, and clear any binding already made to this forge.
`fyrden deploy --ci-forge-actions off` applies to that deploy only. With `keep_vars: true` and no
value in `apps/api/wrangler.jsonc`, Wrangler keeps the value from the previous upload, including one an
earlier `--ci-forge-actions…` flag set, so leaving the flag out later does not restore the default for
either switch: pass the flag explicitly (`on`) or set the value in the file
([source of truth](https://developers.cloudflare.com/workers/wrangler/configuration/#source-of-truth),
verified 2026-11-30).

`GET /repos/{owner}/{repo}/actions/action-bindings` lists a repository's bindings. A repository
administrator clears one with `DELETE /repos/{owner}/{repo}/actions/action-bindings/{action_owner}/{action_repo}`,
which is audited; while new bindings are on (`FYRDEN_CI_FORGE_ACTIONS`), the next run binds the pair again, and while they are off the pair goes to the runner's default host unbound. A repository holds at most 256 bindings.

### When a forge action cannot be used

A job fails, and never falls back to github.com, when a pair bound to a repository on this forge can no
longer be used: the repository was renamed, moved to another account, deleted or unshared. The job's
error names the pair, `action_unavailable: \`owner/repo\` …`, and the runner never receives the job.
Update the workflow, or clear the binding. GitHub also fails `uses:` after a rename
([renaming a repository](https://docs.github.com/en/repositories/creating-and-managing-repositories/renaming-a-repository)).
A job also fails when:

- its run comes from a fork, and the pair is bound to this forge. A fork's run binds nothing;
- its run's repository moved to another account after the run was created, and the pair is bound to
  this forge;
- the deployment's emergency stop is on (`FYRDEN_CI_FORGE_ACTIONS_DELIVERY=off`) and the pair is bound
  to this forge: its first offer fails, a re-offer is refused, and neither gives the job's token a
  read of an action repository. A task already running keeps the read its token was given, for that
  task's git reads within the usual checks, until it ends. Bindings are kept, and turning the stop
  off restores them;
- it may fetch more than 20 combinations of forge pair and ref: it fails before it is reserved, with
  `ci_too_many_forge_actions`.

### An action only its own repository may read

A repository whose setting is `none` may still use its own actions (`uses: owner/this-repo/path@ref`).
Such a job runs only on a runner selected for that repository alone, because any other repository on a
runner can read what the runner caches. Other runners skip the job for ten minutes at a time, and it
shows as waiting for a dedicated runner. Share the repository, or register a runner selected for it
alone. Once it is shared, any runner may take the job: at once while it is offered, and otherwise when
the ten minutes end.

### Composite actions

The runner, not Fyrden, reads the `uses:` of steps inside a composite action's `action.yml`. Fyrden
neither checks nor resolves them. A nested short form always goes to the runner's default action host
(`newRemoteAction` in
[`step_action_remote.go`](https://gitea.com/gitea/runner/src/tag/v6.0.0/act/runner/step_action_remote.go),
verified at v6.0.0 and v5.4.1). A forge action can name another forge action with the runner's own form
`self:owner/repo@ref`, which the runner fetches from this forge with the job's token. Fyrden refuses
that form in workflow files, but cannot see it inside an action.

The job's token reads such a sibling only when the job's own steps also name it, so that the job's
forge actions include it. Sharing the sibling is not enough. With both pinned runners and nothing
cached, a nested `self:` reference to a sibling shared with the organization was refused (404), and
the same reference was fetched in a job whose steps named the sibling directly (measured 2026-11-30,
`tools/ci/runner/forge-actions.test.ts`).

A nested reference can also read a cached copy of an action that the job could not fetch. With both
pinned runners, a job's nested `self:` reference read a full commit that the runner had cached for
another repository's job. It still read it after that action repository stopped sharing its actions,
and was refused only once the runner's action cache was removed (measured 2026-11-30, same test).

### After unsharing, or before widening a runner

Unsharing an action repository, or adding repositories to a runner, does not clear what the runner has
already cached. Stop the runner, delete its action cache (`host.workdir_parent` in its configuration,
`$HOME/.cache/act` by default), and start it again, or move it to a fresh directory or machine.
Registering again does not clear the cache: it saves only the credential (`register.go`:
[v6.0.0](https://gitea.com/gitea/runner/src/tag/v6.0.0/internal/app/cmd/register.go),
[v5.4.1](https://gitea.com/gitea/runner/src/tag/v5.4.1/internal/app/cmd/register.go)).

### Pin forge actions to a full commit

Name a forge action by its full commit (`owner/repo@<40 hex digits>`). Anyone who can push to the
action repository can move a tag or a branch. A full commit also costs least: an uncached fetch by full
commit made 3 requests to the forge, by tag 4, and by a full ref such as `refs/heads/topic` 8, and a
cached full commit made none (measured 2026-11-30 with both pinned runners). A job's reservation is
charged for each forge pair and ref its own steps name at 8 requests, the largest single fetch
measured; references nested in composite actions are fetched separately and not charged.

### Forms Fyrden refuses

Fyrden refuses these when it reads the workflow:

- `self:owner/repo@ref`. A composite action may use it (see Composite actions above).
- `builtin:` references.
- `$/path`. GitHub.com runs it as the action at that path in the same repository at the running
  commit, with no checkout; GitHub Enterprise Server does not
  ([workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#example-using-an-action-in-the-same-repository-as-the-workflow-at-the-running-commit-recommended)).
  Fyrden does not support it yet, a gap in compatibility with GitHub.com. Check the repository out and
  use `./path`, or name the repository's own action by short form.
- A reference that names a host: `https://host/owner/repo@ref`, or `host.tld/owner/repo@ref`. A first
  segment with a dot is read as a host. A host without a dot (`localhost/owner/repo@ref`) cannot be
  told from an owner, so Fyrden accepts it and the runner looks for owner `localhost` on its default
  host.
  For a reference starting `https://github.com/`, `http://github.com/` or `github.com/` (any case)
  the refusal says to drop that prefix and write the short form `owner/repo[/path]@ref`, when the
  rest of the reference would be accepted as one; where a short form is fetched from is described
  above. No refusal
  quotes the reference, which can carry a credential.
- `.` or `..` as the owner or repository name.
- A `.`, `..` or empty segment in the path after the repository (`owner/repo/../x@ref`,
  `owner/repo//x@ref`), or a path ending in `/`. GitHub's form never needs one.

## Capacity

- Each runner takes as many jobs at once as its `capacity`. More runners take jobs in parallel; the
  oldest job a runner may take goes first.
- **Free deployments:** a small number of runners serve the whole deployment (2 unless
  `FYRDEN_CI_FLEET` says otherwise), each with a daily polling budget, and jobs share a daily
  allowance. An idle runner costs Worker requests whether or not there is work, so delete those you
  don't use. A runner that spends its daily polling budget is revoked: keep the default `fetch_interval`
  and `fetch_interval_max`, or slower ones where the deployment's budget is lower.
- The runner list shows when a runner registered and why one ended, not whether it is connected: the
  server does not store it. Look at the runner's own log for that.

## If a runner's credential may have leaked

Delete the runner, on its page or with `DELETE /orgs/{org}/actions/runners/{runner_id}`: every later call
with its credential is refused. That does not stop a job it is running, because the runner retries
refused reports without stopping the job
([v6.0.0](https://gitea.com/gitea/runner/src/tag/v6.0.0/internal/pkg/report/reporter.go),
[v5.4.1](https://gitea.com/gitea/runner/src/tag/v5.4.1/internal/pkg/report/reporter.go)). Stop and discard
the machine.

When nothing has leaked, force-cancel the run and see that its job has stopped before you delete the runner: a
deleted runner is never told of the cancellation. Or stop the machine.

A registration token that was never used stops working an hour after it was made. To end it sooner, use
Cancel unused tokens on the runners page, or `DELETE /orgs/{org}/actions/runners/registration-token`: it
cancels every unused token of the organization. A runner registered with one stays until you delete it.
