# ADR-0018: CI: Forgejo/Gitea runner protocol first, GitHub-compatible workflow files

- Status: Accepted, 2026-10-10 (amended 2026-10-10 after review)

> **As built (2026-12-24):** Decision item 4 is built differently. Run state does live in `RunDO`, but CI pipelines are not driven by Cloudflare Workflows and ready jobs do not go through the `ci-dispatch` queue. `RunDO` schedules its work with Fyrden's durable job queue (`JobQueue`, alarm-driven and stored in the object's SQLite). Concurrency groups (item 4b) are held by `ConcurrencyDO`, not `RepoDO` (see [CI concurrency authority](../../decisions/ci-concurrency-authority.md)). Of item 5, only self-hosted runners ship: the stock `gitea/runner`, tested at v6.0.0 and v5.4.1; Fyrden-provisioned VMs and Cloudflare Containers are not built. Of item 6, a fork's pull request runs only on an ephemeral runner that allows forks (`allows_forks`); a fork's `pull_request` run gets no configured secrets, and `pull_request_target` runs the base repository's workflow with its secrets. See [Self-hosted runners](../../ci/runners.md).

## Context

The requirement was for both hosted runners on Fyrden's platform and self-hosted runners "compatible with GitHub/GitLab runners". It was then sharpened: workflow files must be GitHub-compatible, and people must be able to run jobs anywhere (their own machines, other CI capacity, Cloudflare Containers). The question is which runner protocol Fyrden speaks.

Findings from source code:

| Protocol | Surface | Polling | Notes |
|---|---|---|---|
| GitHub `actions/runner` (MIT) | About 15 undocumented endpoints across Pipelines, Run and Results services | 50 s long-poll, sessions | Works against a non-GitHub server only as an emulated GHES backend (runner.server proves it); reverse-engineered contract, runner-version gates, self-update |
| GitLab Runner (MIT) | About 8 JSON endpoints | Short-poll, default 3 s | Job model is GitLab's; `uses:` actions would need expanding by the forge |
| Forgejo/Gitea `runner.v1.RunnerService` (protos MIT) | 5 RPCs: Register, Declare, FetchTask, UpdateTask, UpdateLog (Forgejo adds FetchSingleTask, UpdateStepSummary) | Short-poll every 2–5 s, 5–30 s RPC timeouts | Each task carries one expanded job; the runner executes it with `act`; Connect protocol over HTTP |

- Runners: `gitea/act_runner` is **MIT**; `forgejo/runner` is **GPL-3.0** (use only as a separate program, never linked or bundled).
- The protocol fits Workers: short unary RPCs, state in DOs. Whether stock runners accept HTTP/1.1 unary Connect calls against Workers is unverified.
- act_runner is not GitHub Actions: Forgejo documents differences (the `github` context aliases `forgejo`; `runner.os` can be `undefined`).
- gitorange runs CI on Containers with its own YAML interpreter and supports only `actions/checkout`, `actions/setup-node` and `actions/cache`; any other `uses:` fails. That is the trade-off of skipping a runner protocol.
- Security guidance (GitHub hardening guide, fetched): avoid running untrusted PR code with secrets or write tokens; self-hosted runners should almost never serve public repos; ephemeral (just-in-time) runners reduce risk.

## Decision

1. **Workflow files use GitHub Actions syntax**. Compatibility is a documented, tested subset (ADR-0025); unsupported keys fail with a clear error. One versioned compatibility matrix, `docs/ci/compatibility.md`, generated from the test corpus, is authoritative. `schedule` and `workflow_dispatch` triggers are built in v1.
1a. **Workflow directories**: `.fyrden/workflows/` if present, otherwise `.github/workflows/`, never both. Discovery and precedence are built with tests (both directories present, empty preferred directory, fallback).
2. **Fyrden implements the Forgejo/Gitea `RunnerService` protocol first** in `fyrden-api`. Stock `act_runner` (MIT) is the reference runner in docs and tests. Forgejo's `UpdateStepSummary` and `FetchSingleTask` are implemented if `forgejo-runner` needs them (to be checked against its pinned source), otherwise rejected explicitly.
3. **Fyrden owns orchestration**: it parses workflows, evaluates triggers, expands matrices and `needs`, and dispatches one expanded job per task. Runners execute steps only.
4. **Run state** lives in a **`RunDO`** per run (job graph, job state, log fan-out over WebSockets; durable logs in ADR-0020). A job is marked finished only after its terminal log flush is acknowledged (ADR-0020), and provider teardown waits for that acknowledgement. CI pipelines are driven by Workflows; ready jobs go through the `ci-dispatch` Queue.
4a. **Check attempts.** `check_summaries` rows carry an `attempt_id`. `RepoDO` accepts updates only from the current attempt for `(sha, check_name)`, with guarded state transitions; a re-run creates a new attempt; runner updates are fenced by task id after cancel. Test: a delayed success from a cancelled attempt after a re-run started.
4b. **Concurrency groups.** A registry in `RepoDO` (`concurrency_groups`: group key, owner run id, generation, lease expiry); acquire and release are transactional; with `cancel-in-progress`, `RepoDO` tells the older `RunDO` to cancel. The lease is renewed while the owning job heartbeats (runner `UpdateTask`). When a lease expires, `RepoDO` does not dispatch a new owner until the old `RunDO` acknowledges cancellation **or** a hard timeout passes (the job's `timeout-minutes` plus **Proposed** 5 minutes of grace). An unreachable runner cannot be force-stopped; the guarantee is only that no new owner is dispatched before cancellation is acknowledged or the hard timeout passes. Tests: simultaneous starts; a delayed release from an older owner; lease expiry while the old job keeps running.
5. **Jobs can run anywhere** a runner can reach Fyrden over outbound HTTPS: the user's machines (BYO), Fyrden-provisioned VMs, or Cloudflare Containers (ADR-0019). Logs and artifacts go to R2 (`fyrden-ci`).
6. **Fork PRs get no secrets by default** (ADR-0020). Secrets are scoped to the org and the repo (ADR-0020). Fork `pull_request` runs use the head's workflow with no secrets and a read-only token; `pull_request_target`-style runs use only the base's workflow files. First-time contributors need maintainer approval by default. An approval binds (workflow source SHA, checkout SHA, event, granted secret/token scope) and is invalidated when any of them changes. Fork jobs run on BYO runners only if the runner is labelled to accept untrusted jobs. Tests: modified workflow, force-push after approval, elevated `permissions:` request.

## Consequences

Positive:

- Smallest protocol surface, documented in open protos, with two existing runner implementations.
- Existing `.github/workflows` files mostly work; Fyrden controls the graph and the runner handles step execution, including `uses:` actions via `act`.
- Runners poll outbound, so they can run behind NAT on any platform.

Negative:

- Stock GitHub `actions/runner` and GitLab Runner do not connect in v1.
- `act`'s compatibility gaps become Fyrden's gaps; users see differences from GitHub Actions.
- Fyrden must implement workflow parsing, expressions, matrices and `needs` itself.
- GPL-3.0 forgejo-runner can be used by operators but cannot be bundled.

Follow-ups (**Open** unless noted):

- Verify Connect HTTP/1.1 unary calls from stock act_runner against Workers before committing the handler shape.
- How `act` fetches `uses:` actions (from GitHub or a mirror) and whether Fyrden proxies or mirrors actions (unverified).
- Runtime environment contract (`ACTIONS_RUNTIME_URL`, `ACTIONS_RUNTIME_TOKEN`, `ACTIONS_RESULTS_URL`) needed by artifact/cache actions (ADR-0020).
- GitLab Runner or GitHub runner emulation as later protocols (both were mentioned in the requirement; Forgejo/Gitea comes first). Not scheduled.
- Approval gates for `pull_request_target`-style triggers on untrusted code (resolved after review: item 6).
- Which workflow directories are read (resolved: item 1a).

## Alternatives considered

- **Emulate GitHub's runner broker.** Rejected for v1: undocumented, about 15 endpoints, 50 s long-polls and session state, runner-version gates; a multi-week project with ongoing tracking.
- **GitLab Runner protocol.** Rejected for v1: GitLab job model, and `uses:` actions would need forge-side expansion.
- **Own YAML interpreter running steps in Containers (gitorange model).** Rejected: supports only a few actions and keeps the step runtime inside the forge.
- **Bundle forgejo-runner.** Rejected: GPL-3.0 conflicts with an Apache-2.0 distribution (ADR-0024).

## Evidence

- https://gitea.com/gitea/actions-proto-def
- https://code.forgejo.org/forgejo/actions-proto
- https://gitea.com/gitea/act_runner
- https://forgejo.org/docs/latest/user/actions/reference/
- https://docs.github.com/en/actions/security-for-github-actions/security-guides/security-hardening-for-github-actions
