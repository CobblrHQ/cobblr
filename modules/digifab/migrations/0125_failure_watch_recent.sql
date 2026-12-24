-- The failure watch rings on a pattern of recent pictures, not on one (#10032). All additive.
--
-- digifab_failure_watch.recent: the last few scores of the print being watched, newest last, comma separated
--   ("0.02,0.94,0.76"). NULL until a picture is scored. It is read to ask "do 2 of the last 4 look bad".
--
-- Manual recovery: the statement can be rerun after an interruption.
ALTER TABLE digifab_failure_watch ADD COLUMN IF NOT EXISTS recent text;
