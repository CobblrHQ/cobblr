-- Refused event postings stay here until the books can take them.
-- Recovery: restore this table and receipt posting_note from the workspace backup.
create table if not exists accounting_event_inbox (
  id text primary key,
  sequence bigserial not null,
  event text not null,
  payload jsonb not null,
  received_at timestamptz not null default now(),
  last_error text
);
alter table accounting_receipts add column if not exists posting_note text;
