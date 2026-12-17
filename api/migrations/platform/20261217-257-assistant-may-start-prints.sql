-- The owner's switch that lets one assistant connection start a print, and the
-- one-use authorizations a start spends (#9910). Additive: every existing
-- connection has no row, which reads as off, and no existing action declares
-- anything the switch could open.

-- What an action's manifest says the owner may unlock for it
-- (`exposes.actions[].ownerMayAllow`): one closed value, 'start-a-print'.
-- Null is every action that declares nothing. Re-synced from the manifests on
-- every boot.
ALTER TABLE entity_actions ADD COLUMN IF NOT EXISTS owner_may_allow text;

-- One switch per assistant connection and per workspace. A connection is an
-- API token ('token') or a connector signed in with OAuth ('grant', so that
-- the hourly rotation of its access tokens keeps the setting). A token made
-- with another token has no row: it follows its parent, read live.
CREATE TABLE IF NOT EXISTS assistant_start_switches (
  org_id          uuid        NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  connection_kind text        NOT NULL CHECK (connection_kind IN ('token', 'grant')),
  connection_id   uuid        NOT NULL,
  may_start_prints boolean    NOT NULL DEFAULT false,
  set_by          uuid        REFERENCES users(id) ON DELETE SET NULL,
  set_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, connection_kind, connection_id)
);

-- One owner go-ahead, one start. A row is claimed before the driver is called
-- and is unique on workspace + connection + request id:
--   claimed  the start is in flight, or its outcome is not known: spent
--   started  the printer was sent the start; `result` is the answer to replay
--   refused  Cobblr or the printer refused before anything was sent: not
--            spent, the same request id may be tried again
CREATE TABLE IF NOT EXISTS assistant_start_claims (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid        NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  connection_kind text        NOT NULL CHECK (connection_kind IN ('token', 'grant')),
  connection_id   uuid        NOT NULL,
  request_id      text        NOT NULL,
  state           text        NOT NULL DEFAULT 'claimed' CHECK (state IN ('claimed', 'started', 'refused')),
  user_id         uuid        REFERENCES users(id) ON DELETE SET NULL,
  api_token_id    uuid,
  action_id       text        NOT NULL,
  words           text        NOT NULL,
  words_key       text        NOT NULL,
  device_ref      text        NOT NULL,
  device_serial   text,
  file            text        NOT NULL,
  args_key        text        NOT NULL,
  outcome         text,
  result          jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  settled_at      timestamptz,
  UNIQUE (org_id, connection_kind, connection_id, request_id)
);
CREATE INDEX IF NOT EXISTS assistant_start_claims_words
  ON assistant_start_claims (org_id, words_key, created_at DESC);
