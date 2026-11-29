-- An erased run's offers, found by run in keyset pages to be deleted with their job tokens.
CREATE INDEX ci_tasks_run ON ci_tasks (run_id, id);
