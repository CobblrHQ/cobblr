alter table customer_material_lines drop constraint if exists customer_material_lines_never_works_more_than_came;
alter table customer_material_lines drop constraint if exists customer_material_lines_never_returns_unworked_as_processed;
alter table customer_material_lines add column if not exists qty_consumed numeric(18,4) not null default 0 check (qty_consumed >= 0);
alter table customer_material_moves add column if not exists stock_source_id text;
alter table customer_material_moves drop constraint if exists customer_material_moves_kind_check;
alter table customer_material_moves add constraint customer_material_moves_kind_check check (kind in ('processed', 'scrapped', 'short', 'returned', 'consumed'));
alter table customer_material_lines drop constraint if exists customer_material_lines_never_leaves_more_than_came;
alter table customer_material_lines add constraint customer_material_lines_never_leaves_more_than_came check (qty_returned + qty_scrapped + qty_short + qty_consumed <= qty_received);
alter table customer_material_lines add column if not exists qty_returned_unprocessed numeric(18,4) not null default 0;
alter table customer_material_moves add column if not exists qty_unprocessed numeric(18,4) not null default 0;

-- Packing lists retain the split as it was when each box was sent.
with packed as (
  select r.id as return_id, entry.value,
    row_number() over (partition by r.id order by entry.ordinality) as n
  from customer_material_returns r,
    jsonb_array_elements(r.packing_list->'lines') with ordinality as entry(value, ordinality)
  where (entry.value->>'returned')::numeric > 0
), moved as (
  select m.id, m.return_id, m.qty,
    row_number() over (partition by m.return_id order by l.position, l.id) as n
  from customer_material_moves m join customer_material_lines l on l.id = m.line_id
  where m.kind = 'returned' and m.undone_at is null
)
update customer_material_moves m set qty_unprocessed = greatest(0, moved.qty - (packed.value->>'processed')::numeric)
from moved join packed on packed.return_id = moved.return_id and packed.n = moved.n
where m.id = moved.id;
update customer_material_lines l set qty_returned_unprocessed = coalesce((
  select sum(m.qty_unprocessed) from customer_material_moves m
  where m.line_id = l.id and m.kind = 'returned' and m.undone_at is null
), 0);
alter table customer_material_lines drop constraint if exists customer_material_lines_never_works_more_than_came;
alter table customer_material_lines add constraint customer_material_lines_never_works_more_than_came
  check (qty_processed + qty_scrapped + qty_short + qty_returned_unprocessed + qty_consumed <= qty_received) not valid;
alter table customer_material_lines add constraint customer_material_lines_return_split
  check (qty_returned_unprocessed >= 0 and qty_returned_unprocessed <= qty_returned);
alter table customer_material_moves add constraint customer_material_moves_return_split
  check (qty_unprocessed >= 0 and qty_unprocessed <= qty);

create table if not exists customer_material_stock_deletions (
  stock_part_id text primary key,
  receipt_id uuid not null
);
create table if not exists customer_material_import_operations (
  id uuid primary key default gen_random_uuid(),
  receipt_id uuid not null,
  line_id uuid not null unique,
  stock_part_id text,
  delta numeric(18,4) not null,
  patch jsonb not null,
  stamp text not null
);

alter table customer_material_lines add constraint customer_material_lines_never_returns_unworked_as_processed
  check (qty_returned - qty_returned_unprocessed <= qty_processed) not valid;
