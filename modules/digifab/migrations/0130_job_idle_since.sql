-- A job on a printer that has gone idle without saying how the print ended (or that no print id was ever given for).
--
-- digifab_jobs.idle_since: when the printer first read as not printing while the job was still open; NULL while it prints. Once
--   it has stood for a minute and a half the queue asks a person how the print ended (finished, failed, stopped).
-- digifab_failure_watch.pause_seen_at: when the printer itself read as paused after a pause the failure watch asked for. NULL
--   while Cobblr only knows that it asked.
--
-- Additive only; every statement is IF NOT EXISTS, so the file can be rerun after an interruption.
ALTER TABLE digifab_jobs ADD COLUMN IF NOT EXISTS idle_since timestamptz;
ALTER TABLE digifab_failure_watch ADD COLUMN IF NOT EXISTS pause_seen_at timestamptz;
-- A print paused before this shipped is taken as paused: without it, one a person has since resumed would be paused again.
UPDATE digifab_failure_watch SET pause_seen_at = paused_at WHERE paused_at IS NOT NULL AND pause_seen_at IS NULL;
