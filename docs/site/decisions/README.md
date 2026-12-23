# Architecture decisions

Selected architecture decision records (ADRs) for Fyrden: what was decided, why, and what was rejected.

An ADR records a decision as it was made and dated. It is not a description of current behaviour: where the build differs from a record, the record says so in an "As built" note at its top. The other pages of these docs describe what is shipped on `main`.

The numbers have gaps because only records useful to outside readers are published here. Other records, including the milestone implementation logs, are kept by the project and not published. A record may mention one by number.

| ADR | Decision | Status |
|---|---|---|
| [0001](0001-product-scope-audience-and-scale.md) | Product scope, audience and v1 scale envelope | Accepted |
| [0002](0002-self-hosting-and-portability.md) | Meaning of "self-hostable" and the ports-and-adapters boundary | Accepted |
| [0003](0003-cloudflare-plan-and-cost-efficiency.md) | Cloudflare plan target and cost-efficiency principles | Accepted |
| [0004](0004-github-compatibility-level.md) | GitHub compatibility level ("familiar", own API) | Accepted |
| [0005](0005-api-contract-operation-registry.md) | One operation registry for REST/OpenAPI, MCP and the SDK | Accepted |
| [0006](0006-principals-identity-and-delegation.md) | Principals, agent identity and delegated access | Accepted |
| [0008](0008-git-transport-https-first-ssh-gateway-later.md) | Git transport: HTTPS smart protocol in v1, SSH gateway after v1 | Accepted |
| [0009](0009-data-model-write-and-read-split.md) | Durable Objects as write model, D1 as directory and read models | Accepted |
| [0010](0010-git-engine-storage-layout.md) | Own git engine: immutable packs in R2, refs and pack registry in the repo Durable Object | Accepted |
| [0011](0011-fork-networks.md) | Fork networks share immutable packs | Accepted, with an as-built note |
| [0012](0012-git-engine-safety-invariants.md) | Git engine safety invariants | Accepted |
| [0013](0013-merge-strategies-mergeability-and-conflict-editor.md) | Merge strategies, precomputed mergeability and the web conflict editor | Accepted |
| [0014](0014-branch-protection-and-rulesets.md) | Branch protection as rulesets, enforced at push and at merge | Accepted |
| [0017](0017-events-webhooks-and-notifications.md) | One event stream for webhooks, real-time updates and notifications | Accepted |
| [0018](0018-ci-runner-protocol-and-workflow-compatibility.md) | CI: Forgejo/Gitea runner protocol first, GitHub-compatible workflow files | Accepted, with an as-built note |
| [0024](0024-license.md) | License: Apache-2.0 | Accepted |
| [0035](0035-web-redesign-and-agent-surface-decisions.md) | Web styling and MCP tool shape (decisions D1 and D3) | Accepted in part, with an as-built note |

Two further records live beside the operations docs: [CI concurrency authority](../../decisions/ci-concurrency-authority.md) and [CI log omissions](../../decisions/ci-log-omissions.md).

Facts in the records carry labels: **measured** (observed by the project), **verified** (checked against Cloudflare's or a vendor's documentation or source), **unverified**, and **estimate** (arithmetic on stated assumptions). **Proposed** marks a value not yet measured on a deployment, and **Open** marks a question not yet decided.
