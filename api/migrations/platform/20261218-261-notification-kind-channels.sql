-- A person chooses, for one kind of notification (or a family of kinds), which
-- of their own channels it uses besides the bell. No row: the per-priority
-- defaults decide, as before. Additive: a new table, two columns, and the
-- request index widened by what the request is about.
--
-- channels holds only the optional ones (browser_push, discord_dm); the bell
-- always keeps the notification.
CREATE TABLE IF NOT EXISTS notification_kind_channels (
  user_id    uuid        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- an exact kind ("platform.assistant.print_started") or a family ("platform.assistant.*")
  event_type text        NOT NULL,
  channels   text[]      NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, event_type)
);

-- A setting an assistant asks for can carry arguments (which kind, which
-- channels); `subject` is what the arguments are about, so two requests for
-- different kinds wait side by side while a repeat of one still reuses it.
ALTER TABLE assistant_setting_requests ADD COLUMN IF NOT EXISTS args jsonb;
ALTER TABLE assistant_setting_requests ADD COLUMN IF NOT EXISTS subject text NOT NULL DEFAULT '';
DROP INDEX IF EXISTS assistant_setting_requests_one_waiting;
CREATE UNIQUE INDEX IF NOT EXISTS assistant_setting_requests_one_waiting_per_subject
  ON assistant_setting_requests (org_id, connection_kind, connection_id, setting, subject) WHERE status = 'waiting';
