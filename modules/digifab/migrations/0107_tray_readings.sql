-- A printer keeps its own Loaded filament: what each tray last said.
--
-- One row per (connection, printer, slot): the type and colour the printer's
-- tray reported the last time its report changed. The change is what moves a
-- spool on or off the printer (a tray going empty takes its spool off; a new
-- type and colour finds the spool that matches), so the first reading of a slot
-- is only remembered, never acted on.
--
-- Additive (lint:migration-additive): a new table, nothing the deployed api
-- reads is touched.
--
-- manual recovery if this fails partway: every statement is idempotent, rerun it.
--   DROP TABLE IF EXISTS digifab_tray_readings;

CREATE TABLE IF NOT EXISTS digifab_tray_readings (
  connection_id text NOT NULL,
  serial text NOT NULL,
  slot text NOT NULL,
  -- null = the tray read empty
  tray_type text,
  tray_color text,
  -- when the reading last CHANGED (a repeat of the same reading does not move it)
  changed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, serial, slot)
);
