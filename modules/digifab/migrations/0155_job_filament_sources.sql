ALTER TABLE digifab_jobs
  ADD COLUMN filament_sources jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN filament_sources_acknowledged boolean NOT NULL DEFAULT false,
  ADD COLUMN filament_sources_acknowledged_for text,
  ADD COLUMN filament_source_spools jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE digifab_tray_readings ADD COLUMN source text;
