# ADR-0001: Product scope, audience and v1 scale envelope

- Status: Accepted, 2026-10-10

## Context

Fyrden is a GitHub-like forge that runs on Cloudflare. Three questions shape everything else: who deploys it, who uses it, and how large a deployment has to be on day one.

Forces:

- **Who deploys.** A hosted multi-tenant service and a product that people deploy into their own account need different data shapes. Retrofitting tenant partitioning later is expensive, because Durable Object (DO) ids, D1 databases and R2 key prefixes are fixed at creation. The project's research recommended "build multi-tenant data shapes from the start, deploy single-tenant first".
- **Who uses it.** Coding agents are now a large share of forge traffic. They create many short-lived repos, push often, open PRs and read diffs through APIs rather than a browser. Humans still review and merge. Cloudflare positions its own Artifacts product as "Git for agents", which confirms the demand but leaves the forge layer (PRs, reviews, merges, CI, issues) to others.
- **Scale.** Platform limits bind at specific sizes: 128 MB isolate memory, 2 MB SQLite rows, 30 s DO CPU per request (measured on Free), request bodies of 100 MB (Free/Pro) or 200 MB (Business) (verified). A design sized only for small repos would paint the project into a corner; a design sized for GitHub scale would never ship.

## Decision

1. **Audience and tenancy.** Fyrden is an open-source product that people deploy into their own Cloudflare account. The first target is a single organization per deployment. All data is partitioned per org (org id in every key path, per-org read models, `OrgDO` per org) so the same code can later run as a hosted multi-tenant service.
2. **Primary users.** Agents first, humans second but well served. Every capability is reachable through the API and MCP (ADR-0005) before or alongside the web UI. The web UI stays fully usable for human review, merge and administration.
3. **v1 scale envelope.** v1 documents these limits per deployment: about 1,000 users, repos up to 1 GB, PRs up to about 3,000 changed files. These are **documented, tested support limits, not design drivers**. No component may hard-code them in a way that blocks larger deployments later. Where the engine has no inherent cap (for example, no 1 GB repo cap in the git engine, ADR-0010), the documented limit is a support statement, not a code limit.

## Consequences

Positive:

- One code path serves self-hosted single-org and future hosted multi-tenant deployments.
- Agent workloads (many small repos, API-first access, bursty pushes) are first-class from day one rather than bolted on.
- The scale envelope gives testable targets (fixtures at 1 GB and 3k files) without fixing the architecture to them.

Negative:

- Per-org partitioning adds work that a single-org deployment does not strictly need (org ids in keys, per-org D1 read models, an `OrgDO`).
- "Agents first" means the API, MCP server and token model must be complete before UI polish, which delays a demo-able web experience.

Follow-ups:

- Routing to many per-org D1 read models in a hosted multi-tenant deployment is **Open** (static shard set vs deploy-per-tenant). See ADR-0009.
- Load and fixture tests for the envelope (1 GB repo, 3k-file PR, 1k users) are part of ADR-0025.

## Alternatives considered

- **Hosted multi-tenant service first.** Rejected for v1: it needs billing, abuse handling and tenant routing before the core forge exists. The data shapes still allow it later.
- **Single-tenant data shapes (no org partitioning).** Rejected: migrating DO ids, D1 databases and R2 prefixes later is costly, and the research lean was to build multi-tenant shapes from the start.
- **Human-first forge with an API added later.** Rejected: agent traffic is the reason for the project, and GitHub-style "UI first, API catches up" leaves agents with gaps.
- **Design to the v1 numbers (for example, a 1 GB repo cap in the engine).** Rejected: the numbers must not block bigger ambitions.

## Evidence

- https://docs.gitlab.com/development/cells/
