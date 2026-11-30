---
id: git-core-and-domain
name: Core boundaries and bounded work
paths:
  - "packages/git-core/**"
  - "packages/domain/**"
  - "packages/runner-providers/**"
  - "packages/testing/test/import-boundary.test.ts"
  - "biome.json"
---

`packages/git-core`, `packages/domain` and `packages/runner-providers` have no
Cloudflare imports, including through relative paths or workspace dependencies.
Storage in git-core goes through ports. Cloudflare port implementations
belong in `packages/adapters-cloudflare`; preserve that dependency direction.
Biome and `packages/testing/test/import-boundary.test.ts` enforce it.

Preserve bounded work, caller-visible limits and explicit refusal results.
For git pack/ref changes, trace object validation, reference atomicity and
partial-write recovery. A performance finding must name a concrete input and
work/resource bound such as bytes retained, rows read, commits walked or
steps executed. A loop alone is not evidence of excessive work. Check existing
limits and supported callers before recommending another guard or fallback.

In git-core and domain, require regression tests before behavior changes.
New parsers need fast-check property suites as well as boundary cases.
Verify that failures test the intended contract rather than a test double's
behavior, and that pure packages still run under plain Node.
