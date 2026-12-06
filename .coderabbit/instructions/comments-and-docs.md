---
id: comments-and-docs
name: Comments and operational documentation
paths:
  - "**"
---

Apply AGENTS.md rule 11 to each added comment. Keep a comment only for a
caller-visible contract that types cannot express, an external fact with
its source, a security or data-integrity invariant, or a required tooling
directive with its reason. Prefer precise names and types. Flag comments
that restate code, document private helpers by default or record design
history as NITs to remove; design rationale belongs in the commit or PR text.
Preserve required notices and caller-facing API documentation when they
explain a contract that names and types cannot express.

Apply rule 9 to platform facts in docs and comments: label them measured,
verified with a link, or unverified. A Fyrden value not yet measured on a
deployment is labelled Proposed, as `docs/operations/limits.md` defines it. Separate a repository decision from an
external platform claim. Verify that the source supports the specific claim.

Review operational docs and routing instructions with the same care as
executable code when behavior depends on them. Trace commands, ownership,
ordering, restore and key rotation steps to their current callers and
configuration. Report a concrete broken procedure or incorrect contract,
not a request for prose polish or redundant docstrings.
