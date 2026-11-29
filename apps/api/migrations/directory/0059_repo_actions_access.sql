-- Which other repositories of the owner may use a repository's actions and
-- reusable workflows (GitHub's `access_level`). A new owner never inherits
-- the sharing: the trigger resets and audits it whichever Worker version moves
-- the row (the transfer's own audit row names who moved it).
ALTER TABLE repos ADD COLUMN actions_access TEXT NOT NULL DEFAULT 'none'
  CHECK (actions_access IN ('none', 'user', 'organization'));

CREATE TRIGGER repos_actions_access_owner AFTER UPDATE OF owner_id ON repos
WHEN NEW.owner_id IS NOT OLD.owner_id AND NEW.actions_access <> 'none'
BEGIN
  INSERT INTO audit_log (at, action, target_id, details)
  VALUES (unixepoch() * 1000, 'repo.actions_access', NEW.id,
    json_object('from', NEW.actions_access, 'to', 'none', 'reason', 'transfer'));
  UPDATE repos SET actions_access = 'none' WHERE id = NEW.id;
END;
