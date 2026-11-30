---
id: security-ssrf-and-secrets
name: SSRF, secrets and tenant isolation
paths:
  - "apps/**"
  - "packages/**"
  - "tools/ci/**"
  - ".github/**"
  - "docs/operations/**"
---

Outbound fetches of user-supplied URLs must go through `guardedFetch` from
`@fyrden/adapters-cloudflare/net`, implemented under
`packages/adapters-cloudflare/src/net/`. Trace URL provenance, redirects and
address validation before claiming a bypass.

Use the logger from `@fyrden/adapters-cloudflare/obs` and wrap secret values
with `secret()`. Inspect error paths, structured fields and runner output for
unredacted tokens or decrypted secrets. Integration tests capture logs and
reject unredacted tokens; require coverage of new secret-bearing paths.

Check repository and tenant isolation at reads and writes, principal/token
scope and revocation across awaits. For CI, trace trusted versus fork jobs,
secret ownership and encryption scope, runner assignment, log masking and
runner isolation. A repository transfer or restore must not expose one
account's secrets to another. Tie findings to a reachable input, actor and
observable disclosure or unauthorized action.
