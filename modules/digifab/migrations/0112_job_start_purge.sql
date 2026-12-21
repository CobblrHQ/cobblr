-- What a Bambu print was told to purge at its start, and why, kept on the job.
-- Additive only: one nullable column. It is also what the next print to the same printer reads as "the filament last on it".
ALTER TABLE digifab_jobs ADD COLUMN IF NOT EXISTS start_purge jsonb;
