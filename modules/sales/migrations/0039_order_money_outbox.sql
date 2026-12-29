-- An order's money is told to whoever keeps the books (sales.order.money_changed).
--
-- One row per order, marked in the same commit as the payment, the return, the
-- invoice, the cancel, the delete or the goods leaving or coming back that
-- changed it, whatever wrote it. The event carries
-- the order's whole money state, read when it is sent, so changes that come
-- close together are told once and a retry can never tell an old one.
--
-- manual recovery if this fails partway:
--   drop trigger if exists sales_money_changed on sales_payments; (and on sales_returns, sales_order_documents, sales_orders)
--   drop function if exists sales_money_changed(); drop table if exists sales_money_outbox;
--   alter table sales_stock_draws drop column if exists unit_cost, drop column if exists created_at;
create table sales_money_outbox (
  -- Never a foreign key: deleting an order deletes its payments, which mark this row.
  order_id        uuid primary key,
  seq             bigint not null default 1,
  told_seq        bigint not null default 0,
  completed       jsonb not null default '[]'::jsonb,
  attempts        integer not null default 0,
  last_error      text,
  next_attempt_at timestamptz not null default now() + interval '1 minute'
);
create index sales_money_outbox_due_idx on sales_money_outbox (next_attempt_at) where told_seq < seq;

create function sales_money_changed() returns trigger language plpgsql as $$
declare oid uuid;
begin
  if tg_table_name = 'sales_orders' then
    if tg_op = 'DELETE' then oid := old.id; else oid := new.id; end if;
  elsif tg_op = 'DELETE' then oid := old.order_id;
  else oid := new.order_id; end if;
  insert into sales_money_outbox (order_id) values (oid)
    on conflict (order_id) do update set seq = sales_money_outbox.seq + 1, completed = '[]'::jsonb, attempts = 0, next_attempt_at = now() + interval '1 minute';
  return null;
end;
$$;
create trigger sales_money_changed after insert or update or delete on sales_payments
  for each row execute function sales_money_changed();
create trigger sales_money_changed after insert or update or delete on sales_returns
  for each row execute function sales_money_changed();
-- An invoice is made once and never changed; a quote is not money yet.
create trigger sales_money_changed after insert on sales_order_documents
  for each row when (new.kind = 'invoice') execute function sales_money_changed();
create trigger sales_money_changed after update of status on sales_orders
  for each row when (old.status is distinct from new.status and 'cancelled' in (old.status, new.status)) execute function sales_money_changed();

-- What the goods cost goes with an order's money, so a change in what has left
-- the shelf is told too: a draw that finished, a cancel that put stock back,
-- and an order that was deleted.
alter table sales_stock_draws add column unit_cost numeric;
alter table sales_stock_draws add column created_at timestamptz not null default now();
create trigger sales_money_changed after update of completed on sales_stock_draws
  for each row when (new.completed and not old.completed) execute function sales_money_changed();
create trigger sales_money_changed after update of qty_fulfilled on sales_order_items
  for each row when (old.qty_fulfilled is distinct from new.qty_fulfilled) execute function sales_money_changed();

create trigger sales_money_deleted after delete on sales_orders
  for each row execute function sales_money_changed();
