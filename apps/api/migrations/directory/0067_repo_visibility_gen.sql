-- How many times each repository's visibility changed, as its repository object counts them: a
-- visibility is taken only with a higher count (or the same count, to repair a copy the object
-- disagrees with), so a late or repeated copy never replaces a newer one.
ALTER TABLE repos ADD COLUMN visibility_gen INTEGER NOT NULL DEFAULT 0;
