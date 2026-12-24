# ADR-0008: Git transport: HTTPS smart protocol in v1, SSH gateway after v1

- Status: Accepted, 2026-10-10 (amended 2026-10-10 after review)

## Context

Developers expect `git clone git@host:org/repo.git` as well as HTTPS. On Cloudflare, SSH is hard:

- **No option routes raw inbound TCP to a Worker or a Durable Object.** Workers `connect()` is outbound only (confirmed). Containers have no inbound TCP or UDP from end users: "end-users cannot make non-HTTP TCP or UDP requests to a Container instance" (confirmed).
- **Spectrum** supports one SSH app as a paid add-on on Pro and Business (not Free), but its origin must be an IP, hostname or Tunnel virtual network; it cannot target a Worker or a Container (confirmed). Pricing for Pro/Business is unverified (a 2024 forum post says 5 GB/month included, then $1/GB).
- **Tunnel + `cloudflared access ssh`** works with stock `git`, but every client must install `cloudflared` and add a `ProxyCommand` (confirmed). Free-plan eligibility is unverified.
- **External SSH gateway**: a small SSH server (Go: `gliderlabs/ssh`, `charmbracelet/wish` or `golang.org/x/crypto/ssh`) that authenticates keys against the forge API and relays `git-upload-pack`/`git-receive-pack` to the smart-HTTP endpoint. It is the only option that gives stock `git` over SSH with no client setup and no Spectrum. No open-source SSH-to-smart-HTTP bridge was found (one search round). The SSH and smart-HTTP pkt-line payloads are believed to match, making the gateway mostly a relay (unverified, needs a test).
- Every surveyed Cloudflare git project (Artifacts, git-on-cloudflare, Pierre code.storage) is HTTPS-only.

## Decision

1. **v1 is HTTPS-only**: git smart HTTP served by `fyrden-api`. **Fetch and clone use protocol v2 only**; there is no v0/v1 upload-pack. Push uses `receive-pack`, because protocol v2 defines no push. The SHA-1 object format only; SHA-256 later. Backward compatibility with older clients is revisited after v1. **Push options**: `receive-pack` advertises `push-options`, accepts them, and attaches them to the push event and webhooks; they have no server-side semantics in v1. Authentication uses `fyrden_` tokens in the Basic-auth password slot (ADR-0006).
2. **After v1, a Go SSH gateway** (`fyrden-ssh-gateway`, `apps/ssh-gateway`) runs off Cloudflare. It authenticates SSH keys via a Fyrden API call (key fingerprints stored in the D1 directory), mints a short-lived upstream token, and relays to the HTTPS endpoint.
3. **Documented alternatives** for operators who want SSH without running the gateway: Spectrum on Pro/Business (still needs an SSH origin the operator runs) and Tunnel + `cloudflared` for internal teams.
4. The **push body size limit** of the Cloudflare plan (100 MB Free/Pro, 200 MB Business) applies to HTTPS pushes; larger imports use the server-side import path and the chunked-push helper (the multipart upload-session API) defined in ADR-0012. Cloudflare rejects oversized bodies before the Worker runs (verified), so Fyrden cannot customize that 413; the guidance comes from the `fyrden push` preflight and the docs.

## Consequences

Positive:

- One transport to build, test and secure in v1. All auth, rulesets pre-check and streaming logic lives in one place.
- The SSH gateway reuses the HTTPS path, so there is no second protocol implementation in the engine.

Negative:

- Users who rely on SSH remotes must use HTTPS with tokens until the gateway ships.
- Git clients that do not request protocol v2 cannot fetch or clone in v1 (for example git before 2.26 without `protocol.version=2`, or any client configured for v0/v1; version numbers unverified).
- The gateway is a non-Cloudflare component to operate (a VPS or similar), and pack bytes cross it twice (client to gateway, gateway to Fyrden).
- SSH users inherit the HTTPS push body limit, since the gateway posts to the same endpoint.

Follow-ups:

- Prototype the gateway with real `git` clients: protocol v2 `upload-pack`, `receive-pack` with side-band, large pushes; measure throughput and latency.
- Confirm current Spectrum Pro/Business pricing and Tunnel + Access eligibility on Free (unverified).
- Hosting target for the gateway (VPS provider, container image) is **Open**.

## Alternatives considered

- **Spectrum as the main SSH path.** Rejected: paid add-on, one SSH app per zone on Pro/Business, and it still needs an SSH origin outside Workers.
- **SSH inside Cloudflare Containers.** Rejected: no inbound TCP to Containers.
- **Tunnel + `cloudflared` for all users.** Rejected as the default: requires client software and SSH config on every machine.
- **SSH over WebSocket or a custom git remote helper.** Rejected: non-standard clients; fails the "stock `git`" requirement.

## Evidence

- https://developers.cloudflare.com/spectrum/protocols-per-plan/
- https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/
- https://developers.cloudflare.com/containers/platform-details/
- https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/use-cases/ssh/ssh-cloudflared-authentication/
