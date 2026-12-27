-- What a slicer has sent to Cobblr (print from your slicer, #10068): one row an
-- upload, so a slicer's retry is answered without a second print, and the page
-- can say when the last one came.
CREATE TABLE IF NOT EXISTS digifab_slicer_uploads (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL,
  -- "farm", or the printer's machine record id
  target      text NOT NULL,
  file_sha    text NOT NULL,
  file_name   text NOT NULL,
  library_id  uuid,
  job_id      uuid,
  -- the key that sent it, and its size: the daily allowance
  key_id      uuid,
  bytes       bigint NOT NULL DEFAULT 0,
  -- filed | starting | started | refused | waiting
  outcome     text NOT NULL DEFAULT 'filed',
  reason      text,
  print_asked boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS digifab_slicer_uploads_repeat_idx ON digifab_slicer_uploads (user_id, target, file_sha, created_at DESC);
CREATE INDEX IF NOT EXISTS digifab_slicer_uploads_recent_idx ON digifab_slicer_uploads (target, created_at DESC);

-- A slicer starts a print only onto a bed a person has confirmed at least once.
ALTER TABLE digifab_bed_state ADD COLUMN IF NOT EXISTS person_confirmed_at timestamptz;
