-- One customer typed fourteen times was fourteen customers. A typed name is
-- now read against the ones on file, and the copies already made can be
-- merged, with the way back kept here.
--
-- DOWN:
--   drop table if exists sales_customer_merges; drop index if exists sales_customers_same_name_idx;

-- The comparison customer-match.ts makes, so finding a name costs one lookup.
create index if not exists sales_customers_same_name_idx on sales_customers (instance, lower(btrim(regexp_replace(name, '\s+', ' ', 'g'))));

create table if not exists sales_customer_merges (
  id           uuid primary key default gen_random_uuid(),
  instance     text not null,
  -- Never a foreign key: the receipt outlives the customer it names.
  kept_id      uuid not null,
  -- Who was folded in. A record elsewhere that still names one is answered with the kept one.
  dropped_ids  uuid[] not null,
  -- The rows as they were, what moved, and what the kept one was given.
  receipt      jsonb not null,
  created_by   uuid,
  created_at   timestamptz not null default now(),
  undone_at    timestamptz
);
create index if not exists sales_customer_merges_dropped_idx on sales_customer_merges using gin (dropped_ids) where undone_at is null;
