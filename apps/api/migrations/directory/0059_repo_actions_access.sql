-- Which other repositories of the owner may use a repository's actions and
-- reusable workflows (GitHub's `access_level`). A new owner never inherits
-- the sharing: the trigger resets it whichever Worker version moves the row.
ALTER TABLE repos ADD COLUMN actions_access TEXT NOT NULL DEFAULT 'none'
  CHECK (actions_access IN ('none', 'user', 'organization'));

CREATE TRIGGER repos_actions_access_owner AFTER UPDATE OF owner_id ON repos
WHEN NEW.owner_id IS NOT OLD.owner_id AND NEW.actions_access <> 'none'
BEGIN
  UPDATE repos SET actions_access = 'none' WHERE id = NEW.id;
END;
