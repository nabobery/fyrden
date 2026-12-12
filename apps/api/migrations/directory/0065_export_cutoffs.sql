-- Each repository's cutoff in an organization export: whether the repository was still active
-- when the export decided, written once in the same statement that reads its state, so D1 orders
-- every decision against the deletion that marks the repository. A repository deleted before its
-- row is left out of the archive; one deleted after is published as captured. Rows are deleted
-- once the export is published or has failed.
CREATE TABLE export_cutoffs (
  export_id TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  kept INTEGER NOT NULL CHECK (kept IN (0, 1)),
  decided_at INTEGER NOT NULL,
  PRIMARY KEY (export_id, repo_id)
) STRICT;
