-- A tray reading is taken as true only once it has stood still, and a change noticed late asks nobody by itself.
-- All additive.
--
-- digifab_tray_readings.pending_*: a reading that differs from the settled one, since when, and whether this server
--   was listening to the printer when it changed. All null while the printer agrees with the settled reading.
-- digifab_tray_readings.held_*: what a slot held before it read empty, so the same filament coming back is known.
-- digifab_slot_questions.quiet: the change was noticed late, or is the same filament back: no message of its own.
--   Questions that never went out before this are quiet, so an update sends nobody a burst.
--
-- Manual recovery: every statement can be rerun after an interruption.
ALTER TABLE digifab_tray_readings ADD COLUMN IF NOT EXISTS pending_type text;
ALTER TABLE digifab_tray_readings ADD COLUMN IF NOT EXISTS pending_color text;
ALTER TABLE digifab_tray_readings ADD COLUMN IF NOT EXISTS pending_present boolean;
ALTER TABLE digifab_tray_readings ADD COLUMN IF NOT EXISTS pending_since timestamptz;
ALTER TABLE digifab_tray_readings ADD COLUMN IF NOT EXISTS pending_live boolean;
ALTER TABLE digifab_tray_readings ADD COLUMN IF NOT EXISTS held_type text;
ALTER TABLE digifab_tray_readings ADD COLUMN IF NOT EXISTS held_color text;
ALTER TABLE digifab_slot_questions ADD COLUMN IF NOT EXISTS quiet boolean NOT NULL DEFAULT false;
UPDATE digifab_slot_questions SET quiet = true WHERE closed_at IS NULL AND asked_at IS NULL;
