-- A start an assistant was refused leaves a request its owner can tap (#9928).
-- Additive: a new table, nothing existing changes.
--
--   waiting    the owner has not answered; Start and Don't start are offered
--   started    the owner tapped Start and the printer was sent the start
--   declined   the owner tapped Don't start
--   expired    it was not answered in time (read on the next tap or list)
--   failed     the owner tapped Start and the outcome is not known, so it is spent
--
-- A Start the printer or Cobblr refused before sending leaves the request
-- waiting (nothing was spent), with `outcome` saying why.
CREATE TABLE IF NOT EXISTS assistant_start_requests (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid        NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id         uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  connection_kind text        CHECK (connection_kind IN ('token', 'grant')),
  connection_id   uuid,
  connection_name text        NOT NULL DEFAULT 'An AI assistant',
  action_id       text        NOT NULL,
  args            jsonb       NOT NULL DEFAULT '{}'::jsonb,
  printer         text        NOT NULL,
  file            text        NOT NULL,
  words           text,
  status          text        NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'started', 'declined', 'expired', 'failed')),
  outcome         text,
  notification_id uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  decided_at      timestamptz
);
CREATE INDEX IF NOT EXISTS assistant_start_requests_waiting
  ON assistant_start_requests (org_id, user_id, status, created_at DESC);
