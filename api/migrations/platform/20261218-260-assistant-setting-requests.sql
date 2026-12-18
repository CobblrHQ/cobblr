-- An assistant asks its owner to change a setting; the owner approves it in
-- one tap, or in a batch on the approvals page. Additive: a new table and one
-- nullable column.
--
--   waiting    the owner has not answered
--   approved   the owner approved it and the setting was changed
--   declined   the owner declined
--   expired    it was not answered in time (read on the next list or tap)
--   failed     the owner approved it and the change could not be made
--
-- One waiting request per setting per connection: a repeat reuses it.
CREATE TABLE IF NOT EXISTS assistant_setting_requests (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id        uuid,
  org_id          uuid        NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id         uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  connection_kind text        NOT NULL CHECK (connection_kind IN ('token', 'grant')),
  connection_id   uuid        NOT NULL,
  connection_name text        NOT NULL DEFAULT 'An AI assistant',
  setting         text        NOT NULL,
  words           text        NOT NULL,
  asker_request_id text,
  status          text        NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'approved', 'declined', 'expired', 'failed')),
  outcome         text,
  notification_id uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,
  decided_at      timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS assistant_setting_requests_one_waiting
  ON assistant_setting_requests (org_id, connection_kind, connection_id, setting) WHERE status = 'waiting';
CREATE INDEX IF NOT EXISTS assistant_setting_requests_by_owner
  ON assistant_setting_requests (org_id, user_id, status, created_at DESC);

-- The id the assistant itself gave a start it was refused, so a repeat of the
-- same call is the same request.
ALTER TABLE assistant_start_requests ADD COLUMN IF NOT EXISTS asker_request_id text;
