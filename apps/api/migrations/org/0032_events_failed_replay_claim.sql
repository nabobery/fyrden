-- An operator's replay of an account's failed envelope (`admin.events.replay`) claims the record
-- before sending it and records `requeued_at` only once the events queue took it. The claim's
-- token (a replay writes back only under its own) and when it was taken: a claim older than its
-- lease, left by a replay that stopped between claim and record, is taken again. Null when
-- unclaimed.
ALTER TABLE events_failed ADD COLUMN replay_claim TEXT;
ALTER TABLE events_failed ADD COLUMN replay_claimed_at INTEGER;
