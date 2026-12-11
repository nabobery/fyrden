-- The export whose fence holds the repository's directory settings (its name, redirects, template
-- flag and expiry) as they are, and until when, by the clock of the Worker that wrote it. A rename
-- or settings change lands only while no export holds the repository (none named, or its bound
-- passed). An export writes its marker before the repository object raises its fence and clears it
-- after the fence ends, so the marker's bound is never before the fence's.
ALTER TABLE repos ADD COLUMN export_id TEXT;
ALTER TABLE repos ADD COLUMN export_fenced_until INTEGER;
