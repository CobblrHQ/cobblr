-- Handing a stored secret to something outside this server (#10043). Off until
-- a workspace owner switches it on: a workspace with no row here hands nothing
-- over. No table here ever holds a secret in the clear: `sealed` is the value
-- encrypted to the recipient's own public key, kept ten minutes and wiped when
-- it is read, and a value's `mac` in `items` is a keyed digest used only to
-- say the recipient's copy is old. Additive.
CREATE TABLE IF NOT EXISTS secret_handoff_switch (
  org_id      uuid PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE,
  enabled_at  timestamptz NOT NULL DEFAULT now(),
  enabled_by  uuid REFERENCES users(id) ON DELETE SET NULL
);

-- A recipient is a name and an X25519 public key. There is no way to change a
-- key: it is removed and added again, which drops what was asked for it.
CREATE TABLE IF NOT EXISTS secret_recipients (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  name         text NOT NULL,
  public_key   text NOT NULL,
  fingerprint  text NOT NULL,
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS secret_recipients_one_name
  ON secret_recipients (org_id, lower(name));

CREATE TABLE IF NOT EXISTS secret_handoffs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id           uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  recipient_id     uuid NOT NULL REFERENCES secret_recipients(id) ON DELETE CASCADE,
  key_fingerprint  text NOT NULL,
  items            jsonb NOT NULL,
  subject          text NOT NULL,
  reason           text NOT NULL,
  asked_by         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  asker_door       text NOT NULL,
  asker_name       text NOT NULL DEFAULT 'An assistant',
  status           text NOT NULL DEFAULT 'waiting'
                   CHECK (status IN ('waiting', 'approved', 'collected', 'declined', 'expired', 'lapsed')),
  sealed           text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,
  decided_at       timestamptz,
  decided_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  collect_by       timestamptz,
  collected_at     timestamptz
);
CREATE INDEX IF NOT EXISTS secret_handoffs_by_workspace
  ON secret_handoffs (org_id, status, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS secret_handoffs_one_waiting
  ON secret_handoffs (org_id, recipient_id, subject)
  WHERE status = 'waiting';

-- When a password was chosen by the person it signs in. A kept trial starts
-- with random bytes nobody knows, so "has a password" does not say this.
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_chosen_at timestamptz;

-- When each owner became one, and when that ended. A trigger writes it, so no
-- way of changing a membership (nor an older server beside this one) can skip it.
CREATE TABLE IF NOT EXISTS org_owner_times (
  org_id    uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  since     timestamptz NOT NULL DEFAULT now(),
  ended_at  timestamptz,
  PRIMARY KEY (org_id, user_id)
);

CREATE OR REPLACE FUNCTION note_owner_time() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'DELETE' AND NEW.role = 'owner' THEN
    IF TG_OP = 'INSERT' OR OLD.role <> 'owner' THEN
      INSERT INTO org_owner_times (org_id, user_id) VALUES (NEW.org_id, NEW.user_id)
        -- Given back within a day, it is the same ownership: taking it away
        -- and returning it does not make its holder a newer owner.
        ON CONFLICT (org_id, user_id) DO UPDATE SET ended_at = NULL,
          since = CASE WHEN org_owner_times.ended_at <= now() - interval '1 day' THEN now() ELSE org_owner_times.since END;
    END IF;
  ELSIF TG_OP <> 'INSERT' AND OLD.role = 'owner' THEN
    UPDATE org_owner_times SET ended_at = now() WHERE org_id = OLD.org_id AND user_id = OLD.user_id;
  END IF;
  RETURN NULL;
END $$;

CREATE OR REPLACE TRIGGER org_memberships_owner_time
  AFTER INSERT OR DELETE OR UPDATE OF role ON org_memberships
  FOR EACH ROW EXECUTE FUNCTION note_owner_time();

INSERT INTO org_owner_times (org_id, user_id, since)
  SELECT org_id, user_id, joined_at FROM org_memberships WHERE role = 'owner'
  ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION note_password_chosen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.password_chosen_at = CASE WHEN NEW.password_hash <> '' AND NOT NEW.must_reset_password THEN now() END;
  RETURN NEW;
END $$;

-- A new account's password is not noted here: what an insert carries may be
-- random bytes. Every change of an existing one is the person's choice, unless
-- it is a temporary password or none at all.
CREATE OR REPLACE TRIGGER users_password_chosen
  BEFORE UPDATE OF password_hash ON users
  FOR EACH ROW WHEN (NEW.password_hash IS DISTINCT FROM OLD.password_hash)
  EXECUTE FUNCTION note_password_chosen();

-- Accounts from before this: chosen unless a trial link is still open, which is
-- what was read until now, so nothing is asked of anybody less than before.
UPDATE users u SET password_chosen_at = now()
  WHERE u.password_chosen_at IS NULL AND u.password_hash <> '' AND NOT u.must_reset_password
    AND NOT EXISTS (SELECT 1 FROM try_sandbox_tokens t WHERE t.user_id = u.id AND t.revoked_at IS NULL);
