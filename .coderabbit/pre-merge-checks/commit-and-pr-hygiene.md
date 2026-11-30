---
id: commit-and-pr-hygiene
name: Commit and PR hygiene
mode: warning
report: platform
---

Check the PR title, body, commit messages and added public text. Pass when
commits carry their author's DCO sign-off (matching `CONTRIBUTING.md` and CI:
exempt `dependabot[bot]` pull requests), public artifacts omit automatic
assistant attribution or generation-credit trailers, and private internal
planning identifiers or tracking tags are absent. Fail on a missing sign-off
for a non-Dependabot author, an attribution trailer or leaked private tracking
reference. Use generic descriptions in the report rather than repeating
private identifiers.

Also fail if the change relaxes dependency or supply-chain policy without
an exact, dated and reasoned exception, or introduces an unpinned dependency.
Distinguish explanatory references to public tooling from attribution lines.
Pass when the evidence satisfies these conditions; if commit metadata cannot
be read, state that limitation instead of claiming sign-offs were checked.
