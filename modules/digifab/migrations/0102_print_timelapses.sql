-- Timelapses: a picture per layer while a printer with a camera prints, a video
-- at the end, and the pictures a print-update rule posted, kept. Additive only.
--
-- The pictures themselves live in the platform's file store (private to the
-- workspace); these tables hold what each one is and which print it belongs to.
--
-- manual recovery if this fails partway: every statement is idempotent, rerun it.

CREATE TABLE IF NOT EXISTS digifab_timelapse_settings (
  id boolean PRIMARY KEY DEFAULT true,
  -- What a printer with a camera gets when it has no choice of its own.
  enabled boolean NOT NULL DEFAULT false,
  -- null until a person answered the one-time prompt; an update never sets it.
  chosen_at timestamptz,
  max_mb integer NOT NULL DEFAULT 4096,
  picture_days integer NOT NULL DEFAULT 30,
  video_days integer NOT NULL DEFAULT 365,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT digifab_timelapse_settings_singleton CHECK (id)
);

-- null = follow the workspace setting; false = this printer is off; true = on.
ALTER TABLE digifab_device_settings ADD COLUMN IF NOT EXISTS timelapse boolean;

CREATE TABLE IF NOT EXISTS digifab_timelapses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id text NOT NULL,
  serial text NOT NULL,
  -- the shared picture feed's id for this print
  print_key text NOT NULL,
  job_id uuid,
  title text,
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  end_state text,
  frame_count integer NOT NULL DEFAULT 0,
  total_layers integer,
  thumb_frame_id uuid,
  video_file_id uuid,
  video_bytes bigint NOT NULL DEFAULT 0,
  video_frames integer,
  video_status text NOT NULL DEFAULT 'none',
  video_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (connection_id, serial, print_key)
);
CREATE INDEX IF NOT EXISTS digifab_timelapses_printer ON digifab_timelapses (connection_id, serial, started_at DESC);
CREATE INDEX IF NOT EXISTS digifab_timelapses_job ON digifab_timelapses (job_id) WHERE job_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS digifab_timelapse_frames (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  timelapse_id uuid NOT NULL REFERENCES digifab_timelapses(id) ON DELETE CASCADE,
  file_id uuid NOT NULL,
  -- 'layer' a picture the print made; 'bed-clear' a person's word the bed is clear
  kind text NOT NULL DEFAULT 'layer',
  taken_at timestamptz NOT NULL,
  layer integer,
  total_layers integer,
  state text,
  bed_c real,
  nozzle_c real,
  light boolean,
  bytes integer NOT NULL DEFAULT 0,
  confirmed_by text,
  confirmed_by_user uuid,
  -- the last-layer picture: the video's thumbnail, kept as long as the video
  keep boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS digifab_timelapse_frames_print ON digifab_timelapse_frames (timelapse_id, taken_at);
CREATE INDEX IF NOT EXISTS digifab_timelapse_frames_age ON digifab_timelapse_frames (taken_at);

-- What a print-update rule posted, kept: the words and the picture.
CREATE TABLE IF NOT EXISTS digifab_print_posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_id uuid REFERENCES digifab_print_rules(id) ON DELETE SET NULL,
  connection_id text NOT NULL,
  serial text NOT NULL,
  event text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  channel_label text,
  photo_file_id uuid,
  photo_bytes integer NOT NULL DEFAULT 0,
  posted_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS digifab_print_posts_printer ON digifab_print_posts (connection_id, serial, posted_at DESC);
