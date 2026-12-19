-- A job keeps the filament length its printer's firmware counted.
--
-- Duet (RepRapFirmware) and Klipper count what the extruders really pushed
-- (job.rawExtrusion; print_stats.filament_used). Each poll of a job keeps the
-- largest such count it saw, in millimetres per extruder, so the figure is still
-- there when the job ends and the printer's own counter resets for the next one.
--
-- Additive (lint:migration-additive): a new nullable column.
--
-- manual recovery if this fails partway: every statement is idempotent, rerun it.
--   ALTER TABLE digifab_jobs DROP COLUMN IF EXISTS firmware_extruded_mm;

ALTER TABLE digifab_jobs ADD COLUMN IF NOT EXISTS firmware_extruded_mm jsonb;
