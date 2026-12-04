-- Runs with a queued job that no serving runner could take when it was checked (a public
-- repository's job, a fork job): unreserved and unpublished, so nothing else names them. A runner
-- registered, or given wider access, wakes the runs of its account it may now take; each run's
-- dispatch resync stays the recovery. One row per run, written and deleted by the run itself.
CREATE TABLE ci_waiting_runs (
  run_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, repo_id TEXT NOT NULL,
  fork INTEGER NOT NULL CHECK (fork IN (0, 1)), listed_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
-- An account's waiting runs, oldest first, for a wake to read a bounded page of.
CREATE INDEX ci_waiting_runs_account ON ci_waiting_runs (account_id, listed_at);
-- A repository's waiting runs of the account, fork jobs apart, oldest first: for a wake of a runner
-- just given the repository.
CREATE INDEX ci_waiting_runs_repo ON ci_waiting_runs (account_id, repo_id, fork, listed_at);
