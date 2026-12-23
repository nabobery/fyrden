# ADR-0024: License: Apache-2.0

- Status: Accepted, 2026-10-10 (amended 2026-10-10 after review)

## Context

Fyrden is open source and meant to be deployed by others (ADR-0001). The license affects who adopts it, whether a hosted competitor can run it without contributing back, and which dependencies Fyrden may bundle.

Dependency licenses found in the research:

| Component | License | Source |
|---|---|---|
| `@pierre/diffs` and its themes | Apache-2.0 | npm tarball |
| Shiki, `@shikijs/transformers`, `lru_map`, `hast-util-to-html` | MIT | npm |
| `diff` (jsdiff) | BSD-3-Clause | npm |
| `gitea/act_runner` | MIT | repo LICENSE |
| `forgejo/runner` | **GPL-3.0** | repo LICENSE |
| Forgejo `actions-proto` | MIT (Gitea's proto repo license unverified) | repo LICENSE |
| chr33s/git | MIT (design reused, dependencies not) | source survey |
| gitorange | Apache-2.0 | source survey |
| cf-git-durable-object | no license (do not reuse code) | research report |
| Zoekt | Apache-2.0 | code search research |
| `@cloudflare/workers-oauth-provider` | no license statement in README (unverified) | agent identity research |
| garm | Apache-2.0 | runner provider research |

## Decision

1. **Fyrden is licensed Apache-2.0**.
2. **AGPL for the server components can be revisited** if a hosted business is planned. Under the contributor policy (DCO, inbound = outbound Apache-2.0), Apache-2.0 §4 lets the project ship later versions of the whole work under other terms such as AGPL-3.0, so outside contributions do not block that move and no contributor agreement is needed for it. A CLA is needed only if AGPL + commercial dual licensing becomes a plan, and only for contributions after that point.
3. Dependency rules that follow from Apache-2.0:
   - GPL-3.0 components (forgejo-runner) are never linked or bundled; they may be used as separate programs over the wire protocol (ADR-0018).
   - Code without a license (cf-git-durable-object) is not reused.
   - Apache-2.0 dependencies keep their LICENSE/NOTICE files in distributions.

## Consequences

Positive:

- Low-friction adoption by companies and individuals; explicit patent grant.
- Compatible with the main dependencies (Apache-2.0, MIT, BSD-3).

Negative:

- A third party can host Fyrden as a service without contributing changes back, unless the AGPL revisit changes this.
- Switching to AGPL later is possible (Apache-2.0 §4), but code released before the switch stays available under Apache-2.0, and AGPL + commercial dual licensing would need a CLA for later contributions.

Follow-ups:

- **Open**: AGPL-for-server decision, tied to whether a hosted business is planned. Not time-bound by outside contributions (item 2).
- Confirm the license of `@cloudflare/workers-oauth-provider` and Gitea's `actions-proto-def` before shipping.
- Contributor policy (resolved): **DCO** (`Signed-off-by` on every commit, checked in CI), inbound = outbound under Apache-2.0. Apache-2.0 §4 lets the project ship later versions of the whole work under different terms (for example AGPL-3.0), and the FSF lists Apache-2.0 as compatible with GPLv3/AGPLv3, so DCO does not block an AGPL move for the server. What DCO does not give is the right to sell commercial licenses for code contributed after such a move; that would need a CLA (the route Grafana took in 2021). Revisit only if AGPL + commercial dual licensing becomes a plan.

## Alternatives considered

- **AGPL-3.0 now.** Not chosen for v1: may deter adopters; kept as an explicit revisit item.
- **MIT.** Not chosen: no explicit patent grant.
- **Source-available licenses (BSL and similar).** Not considered compatible with the open-source goal.

## Evidence

- https://www.apache.org/licenses/LICENSE-2.0
- https://www.gnu.org/licenses/agpl-3.0.html
