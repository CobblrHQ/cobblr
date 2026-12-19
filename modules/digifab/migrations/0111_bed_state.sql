-- Per-printer bed state, its history, per-print part outcomes, and the per-printer removal switch.
-- Additive only. Manual recovery: every statement is IF NOT EXISTS, so the file can be rerun after an interruption.
--
-- digifab_bed_state: one row per printer, the shared record of whether its bed can take the next print.
--   state: printing | needs_clearing | clear. A printer with no row is Clear (nothing is known to say otherwise).
--   A digifab_device_attention row with a print-* reason is how Needs clearing looks; this row carries its detail.
-- digifab_bed_history: every report heard about a bed, applied or kept as history only.
-- digifab_part_outcomes: what happened to a print's parts, kept with the job (and its Make), apart from the bed.
CREATE TABLE IF NOT EXISTS digifab_bed_state (
  connection_id     uuid NOT NULL,
  remote_device_id  text NOT NULL,
  state             text NOT NULL DEFAULT 'clear' CHECK (state IN ('printing', 'needs_clearing', 'clear')),
  print_ref         text,
  print_kind        text CHECK (print_kind IN ('job', 'observed')),
  ended_how         text CHECK (ended_how IN ('finished', 'failed', 'cancelled')),
  sub_status        text,
  confirmed_by      text CHECK (confirmed_by IN ('person', 'camera', 'person_via_assistant')),
  confirmed_by_user text,
  confirmed_via     text,
  picture_urls      jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_clear_at     timestamptz,
  state_since       timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, remote_device_id)
);

CREATE TABLE IF NOT EXISTS digifab_bed_history (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  connection_id     uuid NOT NULL,
  remote_device_id  text NOT NULL,
  at                timestamptz NOT NULL DEFAULT now(),
  event             text NOT NULL,
  applied           boolean NOT NULL,
  from_state        text,
  to_state          text,
  print_ref         text,
  actor             text,
  detail            jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS digifab_bed_history_device ON digifab_bed_history (connection_id, remote_device_id, at DESC);

CREATE TABLE IF NOT EXISTS digifab_part_outcomes (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id              uuid,
  observed_print_id   uuid,
  make_id             uuid,
  connection_id       uuid,
  remote_device_id    text,
  part_name           text,
  whole_plate         boolean NOT NULL DEFAULT false,
  outcome             text NOT NULL CHECK (outcome IN ('removed', 'still_there', 'unknown')),
  by_kind             text NOT NULL CHECK (by_kind IN ('person', 'camera', 'sweep', 'assistant')),
  by_user             text,
  via                 text,
  picture_urls        jsonb NOT NULL DEFAULT '[]'::jsonb,
  recorded_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS digifab_part_outcomes_job ON digifab_part_outcomes (job_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS digifab_part_outcomes_observed ON digifab_part_outcomes (observed_print_id, recorded_at DESC);
CREATE INDEX IF NOT EXISTS digifab_part_outcomes_make ON digifab_part_outcomes (make_id);

-- Off by default. Only a person in the app turns it on.
ALTER TABLE digifab_device_settings ADD COLUMN IF NOT EXISTS bed_removal_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE digifab_device_settings ADD COLUMN IF NOT EXISTS bed_removal_enabled_by text;
ALTER TABLE digifab_device_settings ADD COLUMN IF NOT EXISTS bed_removal_enabled_at timestamptz;
