-- A sign-in link started by a signed-in person finishes only in their browser:
-- the hash of the cookie that browser holds is kept with the pending login.
ALTER TABLE oidc_logins ADD COLUMN IF NOT EXISTS binding_hash text;

-- An account made before its address was confirmed, whose address has since been
-- proven, asks its person once whether what it holds is theirs; the hash names the
-- one session that may answer.
ALTER TABLE users ADD COLUMN IF NOT EXISTS address_question_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS address_question_hash text;
