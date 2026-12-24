-- A Bambu printer's camera uses the address the printer last reported (#10043). Additive.
--
-- digifab_printer_cameras.reported_ip: the private address a Bambu printer last reported (from its own status
--   report, or from the bridge's announcement scan), so its camera needs no typed LAN address. Never an access
--   code, never a network name or hardware address.
--
-- Manual recovery: the statement can be rerun after an interruption.
ALTER TABLE digifab_printer_cameras ADD COLUMN IF NOT EXISTS reported_ip text;
