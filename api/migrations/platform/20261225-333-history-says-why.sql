-- "What happened here, and why" (#10067).
--
-- activity_log.because: what was seen, the rule in plain words and what it led
-- to, on a line an automatic act (or a decision not to act) wrote.
-- chain_id: shared by everything that followed one start (a person's request,
-- a printer's reading), on history lines and on notifications.
-- notifications.outcomes: per channel, whether it took the message.
--
-- Additive (lint:migration-additive): nullable columns only.
--
-- manual recovery if this fails partway: every statement is idempotent, rerun it.
ALTER TABLE activity_log ADD COLUMN IF NOT EXISTS because jsonb;
ALTER TABLE activity_log ADD COLUMN IF NOT EXISTS chain_id text;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS chain_id text;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS outcomes jsonb;

-- A two-commit collection move must rejoin its original request after restart.
ALTER TABLE record_move_intents ADD COLUMN IF NOT EXISTS chain_id text;

-- Indexes are built concurrently after listen by reconcile-story-indexes.ts.
