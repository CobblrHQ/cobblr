-- backup: quality_stock_cost_outbox travels in the whole tenant database dump.
-- No person is stored here; the report owns its history and participants.
-- manual recovery if this fails partway: rerun the migration transaction.
alter table quality_ncrs add column stock_cost jsonb;
create table quality_stock_cost_outbox (
  ncr_id uuid primary key references quality_ncrs(id) on delete restrict,
  costs jsonb not null default '[]'::jsonb,
  seq bigint not null default 1,
  told_seq bigint not null default 0,
  completed jsonb not null default '[]'::jsonb,
  attempts integer not null default 0,
  last_error text,
  next_attempt_at timestamptz not null default now() + interval '1 minute'
);
create index quality_stock_cost_due_idx on quality_stock_cost_outbox(next_attempt_at) where told_seq < seq;
