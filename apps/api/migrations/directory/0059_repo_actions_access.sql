-- Which other repositories of the owner may use a repository's actions and
-- reusable workflows (GitHub's `access_level`); a transfer resets it to 'none'.
ALTER TABLE repos ADD COLUMN actions_access TEXT NOT NULL DEFAULT 'none'
  CHECK (actions_access IN ('none', 'user', 'organization'));
