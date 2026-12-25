-- One open print per printer among the prints Cobblr did not start. Two readers that saw the same start (the printer's own feed
-- and the watcher of every brand) could each record one, and a card start could open a second beside one never closed.
-- The newest of each printer's open prints stays; the older ones ended without a report, so they are closed here.
UPDATE digifab_observed_prints o
   SET status = 'completed', ended_at = COALESCE(o.idle_seen_at, now())
 WHERE o.status = 'printing' AND o.ended_at IS NULL
   AND EXISTS (
     SELECT 1 FROM digifab_observed_prints n
      WHERE n.connection_id = o.connection_id AND n.serial = o.serial
        AND n.status = 'printing' AND n.ended_at IS NULL
        AND (n.created_at, n.id) > (o.created_at, o.id));

CREATE UNIQUE INDEX IF NOT EXISTS digifab_observed_prints_one_open
  ON digifab_observed_prints (connection_id, serial)
  WHERE status = 'printing' AND ended_at IS NULL;
