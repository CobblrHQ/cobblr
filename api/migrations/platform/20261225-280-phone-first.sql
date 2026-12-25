-- A registered phone gets what a Discord message would, and Discord stops for
-- what the phone accepted (#10065, the owner's decision). The two things a
-- person can have chosen are recorded, so a default never overrides them.
ALTER TABLE push_settings ADD COLUMN IF NOT EXISTS min_priority_chosen boolean NOT NULL DEFAULT false;
ALTER TABLE push_settings ADD COLUMN IF NOT EXISTS discord_too boolean NOT NULL DEFAULT false;
ALTER TABLE push_settings ADD COLUMN IF NOT EXISTS phone_first_note_owed boolean NOT NULL DEFAULT false;

-- Anyone who was asked already, or moved the threshold off the old default, keeps what they have.
UPDATE push_settings SET min_priority_chosen = true WHERE handoff_asked_at IS NOT NULL OR min_priority <> 'high';
UPDATE push_settings SET discord_too = true WHERE handoff_asked_at IS NOT NULL;

-- A person with a device and a connected Discord, never asked, gets the phone in the message's place: told once.
INSERT INTO push_settings (user_id, phone_first_note_owed)
  SELECT DISTINCT p.user_id, true FROM push_subscriptions p
    JOIN discord_connections d ON d.user_id = p.user_id AND d.verified
  ON CONFLICT (user_id) DO UPDATE SET phone_first_note_owed = (push_settings.handoff_asked_at IS NULL);
