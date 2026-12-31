-- Outside watcher observations are advisory, separate from bed confirmation.
-- Additive. Manual recovery: rerun these idempotent statements.
CREATE TABLE IF NOT EXISTS digifab_outside_watchers (
  id text PRIMARY KEY,
  label text NOT NULL,
  key_hash text NOT NULL UNIQUE,
  rate_window timestamptz NOT NULL DEFAULT now(),
  rate_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS digifab_outside_printers (
  watcher_id text NOT NULL REFERENCES digifab_outside_watchers(id) ON DELETE CASCADE,
  printer_id text NOT NULL,
  name text NOT NULL,
  machine_id text,
  PRIMARY KEY (watcher_id, printer_id),
  UNIQUE (watcher_id, machine_id)
);
CREATE TABLE IF NOT EXISTS digifab_outside_events (
  watcher_id text NOT NULL REFERENCES digifab_outside_watchers(id) ON DELETE CASCADE,
  id text NOT NULL,
  printer_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('clear','not_clear','cant_tell','moved','failing','look','trouble','ok')),
  channel text NOT NULL CHECK (channel IN ('bed','print','health')),
  taken_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  say text NOT NULL CHECK (length(say) BETWEEN 1 AND 280),
  score double precision CHECK (score BETWEEN 0 AND 1),
  PRIMARY KEY (watcher_id, id)
);
CREATE INDEX IF NOT EXISTS digifab_outside_events_latest
  ON digifab_outside_events(watcher_id, printer_id, channel, taken_at DESC);

CREATE INDEX IF NOT EXISTS digifab_outside_events_retention
  ON digifab_outside_events(watcher_id, received_at);
