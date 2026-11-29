-- A pending job whose forge action is readable by its own repository alone: until then, only a
-- runner selected for that repository alone may claim it. NULL: any runner that may take it.
ALTER TABLE ci_pending_jobs ADD COLUMN dedicated_until INTEGER;

-- The forge action repositories a job token may read over git, from its task's stored
-- resolution: a JSON object of `owner/name` (ASCII lower case) to {repoId, ownerId, lastTransfer}.
ALTER TABLE ci_job_tokens ADD COLUMN action_grant TEXT;
