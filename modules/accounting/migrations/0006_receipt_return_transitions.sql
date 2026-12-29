-- manual recovery if this fails partway: rerun; each change is idempotent.
alter table accounting_receipts alter column fx_rate drop not null;
update accounting_receipts set fx_rate = null where entry_id is null and amount is null;
create table if not exists accounting_receipt_returns (
  return_id text primary key,
  receipt_id uuid not null references accounting_receipts(id) on delete restrict,
  revision integer not null,
  active boolean not null,
  qty numeric not null,
  amount numeric not null,
  entry_id uuid references accounting_entries(id) on delete restrict
);
alter table accounting_payment_runs add column if not exists ach_cancelled boolean not null default false;
update accounting_payment_runs r set ach_cancelled = true
where r.ach_sealed is not null and exists (
  select 1 from accounting_run_payments p join accounting_items i on i.id = p.item_id
  where p.run_id = r.id and i.void_entry_id is not null
);
