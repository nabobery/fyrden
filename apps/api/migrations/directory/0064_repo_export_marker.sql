-- The export whose fence holds the repository's directory settings (its name, redirects, template
-- flag and expiry), the token of the begin that set it (the repository object keeps the same one
-- with its fence), and until when, by the clock of the Worker that wrote it. A rename or settings
-- change lands only while no export holds the repository (none named, or its bound passed), and a
-- change that lands past a lapsed marker clears it in the same batch: the export can no longer be
-- sealed or renewed. A seal pins the marker before the repository object seals, so no change lands
-- between them.
ALTER TABLE repos ADD COLUMN export_id TEXT;
ALTER TABLE repos ADD COLUMN export_token TEXT;
ALTER TABLE repos ADD COLUMN export_fenced_until INTEGER;
