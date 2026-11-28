-- What CI artifacts took of each UTC day (D1's clock) on Free, per pool, in units
-- (src/ci/artifact-credit.ts): granted to runs 64 units at a time, never refunded.
CREATE TABLE ci_artifact_days (
  day INTEGER PRIMARY KEY CHECK (day >= 0),
  upload INTEGER NOT NULL DEFAULT 0 CHECK (upload BETWEEN 0 AND 9007199254740991),
  reads INTEGER NOT NULL DEFAULT 0 CHECK (reads BETWEEN 0 AND 9007199254740991)
) STRICT;

-- Bytes of assembled and sealed artifacts, per run, as the run last acknowledged them
-- (src/do/run/artifacts.ts): a write with a lower rev changes nothing, and an erased run keeps
-- its row with bytes 0, never changed again.
CREATE TABLE ci_artifact_storage (
  run_id TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL CHECK (bytes >= 0),
  rev INTEGER NOT NULL CHECK (rev >= 0),
  erased INTEGER NOT NULL DEFAULT 0 CHECK (erased IN (0, 1)),
  updated_at INTEGER NOT NULL
) STRICT;

-- The deployment's total, kept equal to the sum of ci_artifact_storage.bytes by the triggers.
CREATE TABLE ci_artifact_storage_total (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  bytes INTEGER NOT NULL CHECK (bytes >= 0)
) STRICT;
INSERT INTO ci_artifact_storage_total (id, bytes) VALUES (1, 0);

CREATE TRIGGER ci_artifact_storage_total_insert AFTER INSERT ON ci_artifact_storage
BEGIN
  UPDATE ci_artifact_storage_total SET bytes = bytes + NEW.bytes WHERE id = 1;
END;
CREATE TRIGGER ci_artifact_storage_total_update AFTER UPDATE OF bytes ON ci_artifact_storage
BEGIN
  UPDATE ci_artifact_storage_total SET bytes = bytes + NEW.bytes - OLD.bytes WHERE id = 1;
END;
