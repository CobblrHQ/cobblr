-- One request for every printer whose camera needs its owner (#10032). All additive.
--
-- digifab_printer_cameras.name: the printer's name as the farm shows it, so the one request can say
--   "P1P 1, P1P 2 and A1 #1 can't be watched: enter their access codes" without asking the printer again.
-- digifab_printer_cameras.asked_at: when the owner was last asked about this printer. A printer with
--   no asked_at is new to the ask; none of this holds an access code.
--
-- Manual recovery: every statement can be rerun after an interruption.
ALTER TABLE digifab_printer_cameras ADD COLUMN IF NOT EXISTS name text;
ALTER TABLE digifab_printer_cameras ADD COLUMN IF NOT EXISTS asked_at timestamptz;
