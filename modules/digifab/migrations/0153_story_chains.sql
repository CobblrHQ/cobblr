-- Durable story chains bridge a reading, settling, and the eventual question.
-- The tray readings already keep the before-state; no second slot memory.
-- Additive: nullable columns on existing tables.
-- Manual recovery: rerun these idempotent statements.
ALTER TABLE digifab_tray_readings ADD COLUMN IF NOT EXISTS pending_chain_id text;
ALTER TABLE digifab_slot_questions ADD COLUMN IF NOT EXISTS chain_id text;

-- A full year of observed prints is read as one bounded device page.
CREATE INDEX IF NOT EXISTS digifab_observed_prints_story_device
  ON digifab_observed_prints (connection_id, serial, created_at DESC);

-- A crash after claiming a card must not make an unsent question look asked.
ALTER TABLE digifab_slot_questions ADD COLUMN IF NOT EXISTS asking_at timestamptz;

-- Retrying a gathered card keeps its identity even if its questions reorder.
ALTER TABLE digifab_slot_questions ADD COLUMN IF NOT EXISTS card_id text;
