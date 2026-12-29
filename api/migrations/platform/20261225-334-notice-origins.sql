-- A gathered late notice keeps the chain and record of every update in it, so
-- each record's own story can still show how it was delivered.
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS origins jsonb;
