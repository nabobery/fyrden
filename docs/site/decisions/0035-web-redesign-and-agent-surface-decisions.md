# ADR-0035: Web styling and MCP tool shape

- Status: Accepted in part. Proposed 2026-12-19, rechecked against `origin/main` at `205db7b8` on 2026-12-24:
  - D1: Accepted and implemented (`#345` through `#352`; `legacy.css` removed in `#373`). Amends ADR-0015.
  - D3 items 1 to 3: Accepted and implemented (`pulls.status.get` in `#361`; per-caller `tools/list` and `toolset` in `#379`).
  - D3 item 4: Proposed (waits on a measurement).

> **As built (2026-12-24):** This page publishes decisions D1 and D3 only. `pulls.status.get` as shipped lists failing CI jobs by name and conclusion, without a log tail.

## Context

A UI and agent-surface audit raised two architecture questions before the web redesign landed:

1. Whether to replace hand-written CSS with Tailwind CSS.
2. Whether MCP should stay a flat mirror of every REST operation or filter `tools/list` and add composite reads.

Facts verified on `origin/main` (`1e487380`) unless marked otherwise. They record the state when the decision was made; the 2026-12-24 recheck at the end of this section gives the state on `205db7b8`.

- **Stylesheets.** Before the redesign (`322d1351`), the web app had one stylesheet: 19.5 KB raw and 4.7 KB gzip (measured on `322d1351`). After `#345` through `#352`, `apps/web/app/app.css` (3,517 bytes) declares `@layer tokens, base, legacy, components, routes;`, importing `apps/web/app/styles/legacy.css` (11,754 bytes) and `apps/web/app/styles/components.css` (3,946 bytes), across 34 `.css` files under `apps/web/app`.
- **Fonts.** `apps/web/app/entry.server.tsx:27` sets `font-src 'self' data:` (verified against `322d1351`), so Google Fonts are blocked. `apps/web/package.json:18-19` pins `@fontsource-variable/geist-mono` and `@fontsource-variable/schibsted-grotesk` at `5.3.1` (OFL-1.1), served from `/assets/`.
- **Third-party markup.** Pages render Markdown from `micromark`, diagrams from `mermaid`, and diffs from `@pierre/diffs`. Tailwind's Preflight reset strips heading sizes, list markers, and margins and turns SVGs into block elements, so it would need overrides for the content a code forge displays most (Tailwind Preflight behavior unverified against this markup; Tailwind output size on this app is unverified).
- **Supply chain (`AGENTS.md` rule 8).** `pnpm-workspace.yaml` enables `strictDepBuilds: true`, `minimumReleaseAge: 1440`, and `trustPolicy: no-downgrade`. How Tailwind v4's `@tailwindcss/oxide` binaries and Vite plugin behave with Vite 8, React Router 8.5.4, and `@cloudflare/vite-plugin` is unverified.
- **Token contract.** `apps/web/app/lib/fjord.ts` and `apps/web/app/app.css` share the palette so pages paint before scripts run; `apps/web/test/fjord.test.ts` checks parity and contrast, and `apps/web/test/colour-literals.test.ts` rejects raw colour literals in component and route stylesheets.
- **MCP registration and size.** `packages/api-contract/ops/` defines 333 operations: 271 MCP tools and 62 with `mcp: false` (counted on `1e487380`). `apps/api/src/mcp/mount.ts:333` registers every MCP tool for every caller, with no `instructions` and no prompts. The project measured 489 KB for 170 tools (`docs/operations/limits.md:767`, 2026-11-07). Current `tools/list` size for 271 tools is unverified (extrapolated at about 780 KB, roughly 150k to 200k tokens).

Recheck on `205db7b8` (2026-12-24):

- `apps/web/app/app.css` declares `@layer tokens, base, components, routes;`. `apps/web/app/styles/legacy.css` and the `legacy` layer are gone (`#373`). The palette uses `light-dark()` tokens (`#362`).
- `tools/list` is narrowed per caller (`apps/api/src/mcp/listing.ts`, `#379`), with an optional `?toolset=` filter, server `instructions` and three prompts. Before narrowing, every credential was listed 275 tools in 805,281 bytes. A user's token with no scopes now lists 281 tools (835,109 bytes); a delegated token with a `metadata:read` and `contents:read` grant lists 77 (268,677 bytes); `?toolset=code` lists 25 (78,681 bytes). These are local test measurements, not a deployment's (`apps/api/test/mcp.test.ts`, recorded in `docs/operations/limits.md`, 2026-12-23). The same test enforces a byte budget per credential (`TOOLS_LIST_BUDGET_BYTES`).

## Decision

### D1. Keep hand-written CSS in cascade layers (accepted, implemented)

Keep hand-written CSS. Do not adopt Tailwind CSS.

1. Use one entry stylesheet (`apps/web/app/app.css`) with cascade layers `tokens`, `base`, `components`, and `routes`. The transitional `legacy` layer held `legacy.css` until `#373` moved its rules into component stylesheets and deleted it.
2. Keep shared CSS beside its TSX component and use `apps/web/test/colour-literals.test.ts` to block raw colour values outside tokens.
3. Self-host Schibsted Grotesk and Geist Mono as exact-pinned OFL packages.
4. Revisit Tailwind only if route stylesheets continue to grow or drift now that `legacy.css` is gone. Before switching, run a spike comparing compressed CSS, HTML, and JS across three equivalent pages.

### D3. Keep one operation registry, add `pulls.status.get`, and filter `tools/list` (items 1 to 3 accepted and implemented; item 4 proposed)

1. Keep `packages/api-contract/ops/` as the single registry for REST, MCP, and OpenAPI. Do not add MCP-only tools.
2. Add `pulls.status.get` (tool `get_pull_request_status`) first (implemented in `#361`; the web merge readiness card reads it since `#373`). Return head SHA, mergeability, required checks, review state, unresolved thread count, and failing jobs with a bounded log tail. Flag stale or incomplete results, reuse the existing conflict and required-check decisions, and do not promise a merge will succeed. The web merge panel and agents should read the same operation.
3. Filter `tools/list` per caller by declared `principals` and token permissions, with an optional toolset parameter. Execution-time checks stay authoritative (implemented in `#379`: a tool missing from a caller's list still dispatches and returns the executor's refusal).
4. Add further composite reads only after measuring requests, bytes, and Worker cost per completed review with and without `pulls.status.get`.

## Consequences

Positive:

- D1 avoided Preflight conflicts with Markdown, Mermaid, and `@pierre/diffs`, added no build plugin or native binary, and kept one palette source (`fjord.ts` and `app.css`).
- D3 preserves the no-drift contract while cutting agent round trips and removing tools that can only fail for a given caller.

Negative:

- Hand-written CSS gives agents less standardized utility classes than Tailwind; shared components and `colour-literals.test.ts` carry the consistency burden.
- Filtering `tools/list` per caller makes the list credential-dependent; how MCP clients cache it is unverified.

Open follow-ups:

- Measure requests, bytes and Worker cost per completed review with and without `pulls.status.get` before adding composite reads (D3 item 4).
- Resolved in `#379`: `tools/list` sizes are measured per credential and held to a byte budget in `apps/api/test/mcp.test.ts`.
- Extend `colour-literals.test.ts` only if spacing or radius literals drift in route CSS.

## Alternatives considered

- **Tailwind CSS v4.** Rejected for now. No runtime advantage (both produce static CSS), Preflight conflicts with Markdown, Mermaid, and diffs, extra supply-chain review for `@tailwindcss/oxide` and the Vite plugin, and a second token source alongside `fjord.ts`.
- **MCP-only composite tools outside the registry.** Rejected. Violates ADR-0005 and `AGENTS.md` rule 2.

## Evidence

- The source audit notes are not published.
- D1 implemented in PRs `#345` (`461e4344`), `#346` (`b17fdaee`), `#348` (`8113d081`), `#349` (`775f9009`), `#350` (`882cf5df`), `#351` (`a9b233ea`), and `#352` (`1e487380`); `legacy.css` removed in `#373` (`ecb8aae7`), palette moved to `light-dark()` tokens in `#362` (`4ccc9095`).
- D3 item 3 implemented in `#379` (`de0468d7`); D3 item 2 in `#361` (`98ea45c8`).
- Rechecked on `1e487380`: `apps/web/app/app.css`, `apps/web/test/colour-literals.test.ts`, `apps/web/package.json:18-19`, `apps/api/src/mcp/mount.ts:333`, `docs/operations/limits.md:767`.
- Related ADRs: ADR-0005, ADR-0006, ADR-0015, ADR-0017.
