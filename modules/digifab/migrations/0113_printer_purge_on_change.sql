-- A printer's own switch for "Purge only when the filament changes": off until a person (or their assistant) turns it on.
-- Additive only, with a default, so every existing printer stays off.
ALTER TABLE digifab_device_settings ADD COLUMN IF NOT EXISTS purge_on_change boolean NOT NULL DEFAULT false;
