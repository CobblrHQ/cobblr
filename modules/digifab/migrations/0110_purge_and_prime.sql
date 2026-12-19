-- A printer's purge on loading a filament and its prime line before a print.
--
-- Both are filament that leaves the spool without being in the model, so they
-- count as use (#9953). NULL means the default (2 g a load, 0.5 g a print);
-- 0 turns it off for that printer.
ALTER TABLE digifab_machine_slots ADD COLUMN IF NOT EXISTS load_purge_g numeric;
ALTER TABLE digifab_machine_slots ADD COLUMN IF NOT EXISTS prime_line_g numeric;
