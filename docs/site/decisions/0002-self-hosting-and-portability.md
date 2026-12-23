# ADR-0002: Meaning of "self-hostable" and the ports-and-adapters boundary

- Status: Accepted, 2026-10-10

## Context

"Self-hostable" can mean two different things for a forge built on Cloudflare:

1. **Deploy into your own Cloudflare account.** Cheap and simple, but still bound to Cloudflare's managed services (Workers, Durable Objects, D1, R2, Queues, Workflows).
2. **Run on any hardware**, as Forgejo or Gitea do. That means giving up Durable Objects and Workers for a conventional server, which is a different product.

The project's research called this tension out as "the first thing to settle". Two further facts sharpen it:

- **Cloudflare Artifacts** is a managed, DO-backed git service. It is Paid-only, billing starts 2026-10-14, repos are capped at 1 GB, blobs at 32 MB, and it has no merge API, SSH or documented LFS (verified). It cannot be self-hosted outside Cloudflare.
- **Own engine on DO + R2** is feasible: the Free-plan probe measured 30 s of CPU per DO request, enough for pack work (measured). Prior art (JGit DFS, chr33s/git) shows the shape.

## Decision

1. **Self-hostable means "deploy into your own Cloudflare account"** for now. Cloudflare-only services are acceptable dependencies.
2. **Domain and git logic sit behind ports.** `packages/git-core` and `packages/domain` have no Cloudflare imports. They talk to storage only through ports (`PackStore`, `RefStore`, `BlockCache` for git; repository/event ports for the domain). `packages/adapters-cloudflare` implements the ports with DO, R2, D1, Queues and KV.
3. **The git store is a port with more than one possible adapter.** The own engine (DO + R2, ADR-0010) is the first and default adapter. A Cloudflare Artifacts adapter is optional and may come later. Other engines (for example S3-style storage) can come later through the same port.
4. **Port shape for git storage.** The port is defined as "atomic compare-and-set on one ref-state record, plus listable immutable packs", mirroring JGit DFS (`listPacks`, `commitPack`, `rollbackPack`). This is the contract an S3-style adapter could satisfy with conditional writes, and the DO adapter satisfies with one SQLite transaction (from the engine review).

## Consequences

Positive:

- The project stays honest about its dependency on Cloudflare while keeping the core logic portable and unit-testable without workerd.
- Choosing the own engine first avoids lock-in to a beta-era, Paid-only service with a 1 GB repo cap.
- Pure packages can run in Node or a browser for tests, tools and a future non-Cloudflare runtime.

Negative:

- A deployment still needs a Cloudflare account; it cannot run on a laptop or a VPS in v1.
- Ports add indirection, and some Cloudflare strengths (DO single-writer transactions) must be expressed as port guarantees that other adapters may find hard to meet.
- Supporting a second git adapter (Artifacts) doubles the git test surface if it is ever built.

Follow-ups:

- A non-Cloudflare runtime (for example Node + SQLite + S3) is not planned. **Open** whether and when to pursue it.
- The Artifacts adapter is optional; no milestone includes it. **Open**.

## Alternatives considered

- **Artifacts as the git store, with an own engine later** (the research's original lean). Rejected after the CPU probe: the rule set beforehand was "~30 s on Free → own engine first", and the probe measured 30 s. Artifacts also adds a Paid requirement, a 1 GB cap and lock-in.
- **Run anywhere from day one (conventional server).** Rejected: it means a different runtime and gives up the platform the project is built for.
- **No ports; call Cloudflare APIs directly from domain code.** Rejected: it ties every test to workerd and closes the door on other adapters.

## Evidence

- https://developers.cloudflare.com/artifacts/platform/limits/
- https://github.com/eclipse-jgit/jgit (DFS storage package)
