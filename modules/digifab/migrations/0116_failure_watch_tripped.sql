-- The failure watch used paused_at for two things: "the score crossed the line" and "the printer was paused". They are apart now:
-- tripped_at is when the score crossed (the alert goes out then, whether or not auto-pause is on); paused_at is only set when the
-- printer was really paused; pause_failed_at is a pause that did not arrive, which is tried again on the next picture.
-- Additive only; every statement is IF NOT EXISTS, so the file can be rerun after an interruption.
ALTER TABLE digifab_failure_watch ADD COLUMN IF NOT EXISTS tripped_at timestamptz;
ALTER TABLE digifab_failure_watch ADD COLUMN IF NOT EXISTS pause_failed_at timestamptz;
-- A watch that had already paused counts as tripped too.
UPDATE digifab_failure_watch SET tripped_at = paused_at WHERE tripped_at IS NULL AND paused_at IS NOT NULL;
