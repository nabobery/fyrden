---
id: dependency-pinning
name: Dependency pins and supply-chain policy
paths:
  - "package.json"
  - "**/package.json"
  - "pnpm-workspace.yaml"
  - "pnpm-lock.yaml"
mode: warning
report: platform
---

Pass when added or changed external dependency versions are exact pins,
or `catalog:` references that resolve to exact pins in `pnpm-workspace.yaml`.
Keep shared tools in that catalog. Preserve workspace references for local
packages. Pinned version upgrades belong in a dedicated change.

Fail on ranges or tags, or on changes that weaken release age, trust policy,
exotic dependency restrictions or reviewed build-script enforcement without
a narrow reviewed exception. An exception must name the exact package/version,
review date and reason. Check the lockfile against the declared pins and
report the offending dependency or policy setting. Pass if dependencies and
supply-chain policy are unchanged.
