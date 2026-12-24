-- Replies an agent sent to a reporter on the owner's go: the owner's words, the
-- time, the token and the message. Operator-only; no reporter route selects it.
alter table feedback add column if not exists owner_replies jsonb not null default '[]';
