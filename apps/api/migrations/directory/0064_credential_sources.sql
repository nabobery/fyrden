-- Only explicit NULL identifies a passkey sign-in.
ALTER TABLE sessions ADD COLUMN source_token_id TEXT DEFAULT '';
UPDATE sessions SET revoked_at = unixepoch() * 1000 WHERE revoked_at IS NULL;
CREATE TRIGGER sessions_unknown_source AFTER INSERT ON sessions
WHEN NEW.source_token_id = ''
BEGIN
  UPDATE sessions SET revoked_at = NEW.created_at WHERE id = NEW.id;
END;

ALTER TABLE grants ADD COLUMN source_token_id TEXT;
ALTER TABLE oauth_requests ADD COLUMN source_token_id TEXT DEFAULT '';
ALTER TABLE oauth_requests ADD COLUMN source_expires_at INTEGER;
ALTER TABLE refresh_tokens ADD COLUMN source_token_id TEXT;
CREATE INDEX sessions_source ON sessions(source_token_id);
CREATE INDEX grants_source ON grants(source_token_id);
CREATE INDEX refresh_tokens_source ON refresh_tokens(source_token_id);
CREATE INDEX tokens_source ON tokens(source_id);

ALTER TABLE tokens ADD COLUMN root_source_id TEXT;
CREATE TRIGGER tokens_record_root AFTER INSERT ON tokens
WHEN NEW.source_id IS NOT NULL
BEGIN
  UPDATE tokens SET root_source_id = (
    SELECT coalesce(root_source_id, source_id, id) FROM tokens WHERE id = NEW.source_id
  ) WHERE id = NEW.id;
END;

CREATE TRIGGER tokens_revoke_descendants AFTER UPDATE OF revoked_at ON tokens
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
BEGIN
  UPDATE tokens SET revoked_at = NEW.revoked_at WHERE revoked_at IS NULL AND id IN (
    WITH RECURSIVE descendants(id) AS (
      SELECT id FROM tokens WHERE source_id = NEW.id
      UNION
      SELECT t.id FROM tokens t JOIN descendants d ON t.source_id = d.id
    ) SELECT id FROM descendants
  );
END;

CREATE TRIGGER tokens_revoke_dependents AFTER UPDATE OF revoked_at ON tokens
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
BEGIN
  UPDATE sessions SET revoked_at = NEW.revoked_at WHERE source_token_id = NEW.id AND revoked_at IS NULL;
  UPDATE refresh_tokens SET revoked_at = NEW.revoked_at WHERE source_token_id = NEW.id AND revoked_at IS NULL;
  UPDATE grants SET revoked_at = NEW.revoked_at WHERE revoked_at IS NULL AND
    (source_token_id = NEW.id OR parent_id IN (SELECT id FROM grants WHERE source_token_id = NEW.id));
END;
