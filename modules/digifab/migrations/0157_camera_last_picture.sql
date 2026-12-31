-- The last picture each printer's camera gave, with when it was taken (#10297).
-- The camera feed held it in memory only, so a restart left a printer with no
-- picture until its next print. One row per printer, overwritten: it does not
-- grow. Additive.
--
-- LIFETIME: picture is overwritten in place by the printer's next picture (one
-- row per printer, at most 4 MB) and deleted with its connection.
--
-- Manual recovery: the statement can be rerun after an interruption.
CREATE TABLE IF NOT EXISTS digifab_camera_last_picture (
  connection_id text NOT NULL,
  device_id text NOT NULL,
  picture bytea NOT NULL,
  taken_at timestamptz NOT NULL,
  PRIMARY KEY (connection_id, device_id)
);
