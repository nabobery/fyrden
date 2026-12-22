# Fyrden: notes for coding agents and contributors

Fyrden is an open-source, self-hostable code forge on Cloudflare Workers. Read
this file before changing code. `CONTRIBUTING.md` covers the human process;
`docs/testing.md` covers the test tiers.

## Layout

| Path | What it is | Rule |
|---|---|---|
| `apps/api` | `fyrden-api` Worker (Hono): REST, MCP, git smart HTTP, runner protocol, all Durable Object classes in `src/do/` | Wires packages together; no business rules that belong in `domain` |
| `apps/web` | `fyrden-web` Worker (React Router SSR) | Talks to the API only through the `API` service binding and `ApiRpcContract`. Hand-written CSS sits in `@layer tokens, base, components, routes`. Colours come from Fjord tokens (`app.css`, each a `light-dark()` pair kept equal to `lib/fjord.ts` by `fjord.test.ts`) and fonts from `--font-sans`/`--font-mono`, enforced by `apps/web/test/colour-literals.test.ts`; new rules use `--space-*`, `--radius-*`, `--shadow-*` and `--container*` |
| `packages/git-core` | Pure TypeScript git engine | **No Cloudflare imports.** Storage only through ports |
| `packages/domain` | Principals, repos, PRs, issues, rulesets, releases, CI, costs, events | **No Cloudflare imports** |
| `packages/runner-providers` | CI runner providers: the interface, the scheduler, bring-your-own runners (the contract suite and fake are in `@fyrden/runner-providers/testing`) | **No Cloudflare imports** |
| `packages/adapters-cloudflare` | R2, D1, Durable Object SQLite and Cache API implementations; logging, redaction, SSRF guard | The only package that implements ports with Cloudflare APIs |
| `packages/api-contract` | Zod operation registry → REST routes, OpenAPI, MCP tools | Every API capability is one operation here |
| `packages/sdk` | Typed TypeScript client for the API | `src/generated.ts` is generated from `packages/api-contract`: run `pnpm --filter @fyrden/sdk generate` |
| `packages/cli` | Operator commands `fyrden deploy`, `upgrade`, `doctor`, `destroy`, `push`, `read-model` (`export`, `handshake`, `recover`) and `effects repair`; user commands `auth`, `repo`, `pr`, `issue` and `ci` on `@fyrden/sdk` | Commands that change Cloudflare resources wrap the pinned wrangler. It runs under Node's type stripping, so it and `@fyrden/sdk` import with `.ts` extensions and use only erasable syntax |
| `packages/search` | Placeholder for code search: exports nothing, and no package depends on it | |
| `packages/testing` | Test helpers: unique ids, log capture, SSRF cases (the git CLI sandbox and port fakes live in `@fyrden/git-core/testing`) | Test code only |
| `tools/ci` | What CI runs: DCO, migration and release bump checks, job selection, the smoke test, and the end-to-end, interoperability, conformance, API fuzzing, runner and workflow corpus suites | |
| `tools/loadtest` | Load scenarios: k6 scripts for REST, Node scripts that drive stock git | Loopback targets only, unless `FYRDEN_LOADTEST_ALLOW_REMOTE=1` |
| `tools/bench` | Local benchmarks run by hand (not a workspace package) | Results are local, never deployed measurements |

The import boundary for `git-core`, `domain` and `runner-providers` is enforced
by Biome (`biome.json`) and proven by
`packages/testing/test/import-boundary.test.ts`.

## Commands

```sh
pnpm install
pnpm lint                       # Biome lint + format check
pnpm turbo run typecheck        # also checks generated Worker types are current
pnpm turbo run test             # unit (Node) and workerd integration tests
pnpm turbo run test:coverage    # Istanbul coverage
pnpm turbo run test:shuffle     # workerd suites in shuffled order, several seeds
pnpm turbo run deploy:dry-run   # wrangler deploy --dry-run for both Workers
pnpm turbo run test:e2e         # both Workers together locally, through the service binding
pnpm --filter @fyrden/api types # regenerate worker-configuration.d.ts after editing wrangler.jsonc
pnpm audit                      # known advisories (CI fails on high and critical)
pnpm hooks                      # opt in: lint and typecheck before every push
```

## Rules

1. **Tests first in `git-core` and `domain`.** Write the failing test, see it
   fail for the right reason, then write the code. New parsers get a
   fast-check property suite.
2. **One operation, every surface.** Add an API capability as an operation in
   `packages/api-contract/ops/` with a permission from the table in
   `packages/domain/src/authz/permissions.ts` and allowed principal types,
   and a handler in `apps/api/src/ops/handlers.ts`. REST, MCP and OpenAPI come
   from it; never add a hand-written route for an API capability. A handler
   checks a repository permission itself (`repoFor` in
   `apps/api/src/git/chunked/operations.ts`, or `authorize` in
   `apps/api/src/repos/directory.ts`), and an operation on one repository
   needs an input in `apps/api/test/authz.repo-operations.test.ts`.
3. **Schema changes are forward-only.** Durable Object schemas are lists of
   numbered migrations (`apps/api/src/do/schema/`); never edit a released
   migration. Destructive steps must be marked as contract steps. D1 changes
   are new numbered files in `apps/api/migrations/`; CI refuses a change to
   one already on the base branch. Update the committed expected schema
   snapshots, and add the fixture of each new Durable Object schema version
   with its migration (the latest version has one too).
4. **Never log secrets.** Use the logger from `@fyrden/adapters-cloudflare/obs`;
   wrap secret values with `secret()`. Integration tests fail if any log line
   contains an unredacted token.
5. **Outbound fetches of user-supplied URLs go through `guardedFetch`** in
   `@fyrden/adapters-cloudflare/net`. No exceptions.
6. **Workerd tests share storage within a file.** Use `uniqueId()` for every
   Durable Object name, key and row a test touches.
7. **Tests never depend on time.** Wait on explicit signals (a hook, a value the
   code returns), never on sleeps, timed polling or an alarm happening to be
   pending: under a parallel run every step takes several times longer. The
   `apps/api` workerd setup holds the clock a day ahead so no alarm fires on its
   own; a test runs the alarms it needs. Cost bounds are asserted as work
   (rows, commits walked, steps), never as elapsed time; benchmarks print times
   only under `FYRDEN_BENCH=1`. `setTimeout`, `performance` and the `sleep`
   helper are lint errors in tests; a deliberate exception carries a
   `biome-ignore` with its reason. End-to-end tests start `wrangler dev` only through
   `tools/ci/e2e/wrangler-dev.ts`. Changes to alarms, the outbox, jobs,
   concurrency or workerd test setup follow the whole-suite order checks in
   `docs/testing.md` before merge.
   Before skipping or deleting a flaky test, work through "Flake triage" in
   `docs/testing.md`.
8. **Dependencies are pinned and reviewed.** Shared tools go in the
   `catalog:` of `pnpm-workspace.yaml` as exact versions; never add a range.
   The supply-chain settings there (release age, trust policy, reviewed
   build scripts) stay on: when one blocks an install, investigate and, if
   the package is fine, add a narrow, dated exception with the reason
   (see `trustPolicyExclude`) instead of loosening the setting. Upgrade
   pinned versions in a dedicated change.
9. **Facts need a source.** In docs and comments, mark platform facts as
   measured, verified (with a link) or unverified. Mark a Fyrden value not
   yet measured on a deployment as Proposed (see `docs/operations/limits.md`).
10. **Sign off every commit**, merges included (`git commit -s`, see `CONTRIBUTING.md`). The person
   who submits a change signs off on it and is responsible for it, whoever or
   whatever wrote it.
11. **Comments are the exception.** Prefer precise names and types. Keep a
   comment only for a contract that other modules' callers rely on and types
   can't express, an external fact (with its source), a security or
   data-integrity invariant, or a directive such as `biome-ignore` or
   `@ts-expect-error` with its reason. Don't restate code, document private
   helpers by default, or record design history; design rationale goes in the
   commit message or PR description.

## Verification

Before review, run focused regression tests and checks for the affected code
and its callers. Use pull request CI for broad automated verification. Reuse
results while their relevant inputs remain unchanged. Before merge, account
for required checks, applicable jobs and coverage gaps using
[verification by stage](docs/testing.md#verification-by-stage).

## Task scope and handoffs

Give each implementation worker one logical change and explicit completion
criteria. Resume that worker only to finish the same change or address its
review findings. Start a fresh worker for the next logical change.

At completion, return the revision, uncommitted paths, decisions, checks and
results, evidence paths, review state and remaining work. Assign an owner to
unfinished commands and CI or review waits before retiring the worker. Preserve
active work and review budgets across handoffs. Waiting for external results
belongs to the coordinator, which yields until a completion notification.

## Reviews

Every change gets an adversarial review before merge. A review prompt names
the task and the decisions not to relitigate, the exact diff scope, and asks
for: correctness, edge cases (empty input, boundaries, concurrency, retries),
performance, security, maintainability and repo conventions, listing each
added comment that breaks rule 11 as a NIT to remove before the commit;
completeness (all callers, docs, tests) and leftover cleanup; concrete
attempts to break the change; whether the tests prove what they claim, and
whether any depends on time
(a sleep, a timed wait, an alarm or background work that may or may not have run
yet). Findings come with severity
(BLOCKER, SHOULD-FIX, NIT), file and line, a failure scenario and a fix, and
are verified against the code before anyone acts on them. Reviewers also
follow [REVIEW.md](REVIEW.md) for Fyrden-specific review checks and the review
pass budget.
