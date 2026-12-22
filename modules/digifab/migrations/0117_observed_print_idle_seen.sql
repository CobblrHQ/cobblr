-- The outside-print watcher ends a print only after the printer has read idle twice in a row; this is when it first did.
-- Additive only; IF NOT EXISTS so the file can be rerun after an interruption.
ALTER TABLE digifab_observed_prints ADD COLUMN IF NOT EXISTS idle_seen_at timestamptz;
