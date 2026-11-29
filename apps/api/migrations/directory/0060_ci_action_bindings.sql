-- What each consuming repository's workflows resolve a short-form action `owner/name` to,
-- fixed on first use: repo_id NULL is github.com, else the forge repository first resolved.
-- A binding never follows its repository: renamed, moved, deleted or unshared, it fails closed.
CREATE TABLE ci_action_bindings (
  consumer_repo_id TEXT NOT NULL,
  owner TEXT NOT NULL COLLATE NOCASE,
  name TEXT NOT NULL COLLATE NOCASE,
  repo_id TEXT,
  bound_at INTEGER NOT NULL,
  PRIMARY KEY (consumer_repo_id, owner, name)
) STRICT, WITHOUT ROWID;
