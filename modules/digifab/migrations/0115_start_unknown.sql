-- A start that was sent and never answered (a timeout, a dropped connection): the printer may be printing.
-- The job keeps its bed Printing and waits here until a person (or the printer's own report) says which it was.
-- Additive only; every statement is IF NOT EXISTS, so the file can be rerun after an interruption.
ALTER TABLE digifab_jobs ADD COLUMN IF NOT EXISTS start_unknown_at timestamptz;
