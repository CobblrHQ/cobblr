-- "Which spool is on this printer slot?" asked once per slot, and what a person answered.
--
-- One row per question about a slot. At most one is open per (machine, slot):
-- a later reading of the same slot changes what the open one is about and
-- moves its settle time, it never makes a second question or a second card.
-- The card is sent only once the reading has stood still (asked_at is null
-- until then). An answer closes it (closed_how = 'answered', part_id = the
-- spool); that answer stands against the printer's colour setting until the
-- slot reads empty or its material changes (released_at).
--
-- Additive (lint:migration-additive): a new table, nothing the deployed api
-- reads is touched.
--
-- manual recovery if this fails partway: every statement is idempotent, rerun it.
--   DROP TABLE IF EXISTS digifab_slot_questions;

CREATE TABLE IF NOT EXISTS digifab_slot_questions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  machine_id text NOT NULL,
  slot text NOT NULL,
  -- what the printer's tray said when the question was last touched; null = read empty
  reading_type text,
  reading_color text,
  -- when that reading last changed: the card waits until it has stood still
  changed_at timestamptz NOT NULL DEFAULT now(),
  -- when the card went out; null = not sent yet
  asked_at timestamptz,
  closed_at timestamptz,
  -- 'answered' | 'dismissed' | 'cleared' (the slot read empty) | 'matched' (one spool fits)
  closed_how text,
  -- the spool a person said is on the slot, and the material it was said against
  part_id text,
  material text,
  -- the answer no longer binds: the slot read empty, or its material changed
  released_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS digifab_slot_questions_one_open ON digifab_slot_questions (machine_id, slot) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS digifab_slot_questions_answers ON digifab_slot_questions (machine_id, slot, closed_at DESC) WHERE closed_how = 'answered';

-- A tray is empty, loaded but not defined (in, with no type set), or defined. A Bambu with slots reports
-- presence apart from type (ams.tray_exist_bits); null = the printer does not say (an external holder).
ALTER TABLE digifab_tray_readings ADD COLUMN IF NOT EXISTS present boolean;
