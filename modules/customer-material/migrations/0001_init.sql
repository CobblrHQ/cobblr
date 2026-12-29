-- Customer material: a customer's own parts, here to be worked on and sent back.
--
-- A receipt is one delivery from a customer against their purchase order; its
-- lines are the part numbers in it. Every count after that (processed,
-- scrapped, short, sent back) is a row in customer_material_moves, and the
-- line carries the running totals so the database itself can refuse a count
-- that sends back more than came.

create table if not exists customer_material_receipts (
  id             uuid primary key default gen_random_uuid(),
  receipt_number text not null unique,
  -- The customer's record where there is one (sales:customer), and always the
  -- name, so a receipt still reads when that record or its module is gone.
  customer_kind  text,
  customer_id    text,
  customer_name  text not null,
  customer_po    text,
  packing_slip   text,
  received_on    date not null,
  condition      text not null default 'good' check (condition in ('good', 'damaged', 'mixed')),
  notes          text,
  metadata       jsonb not null default '{}'::jsonb,
  created_by     uuid,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create index if not exists customer_material_receipts_customer_idx on customer_material_receipts (lower(customer_name));
create index if not exists customer_material_receipts_day_idx on customer_material_receipts (received_on desc, id);

create table if not exists customer_material_lines (
  id             uuid primary key default gen_random_uuid(),
  receipt_id     uuid not null references customer_material_receipts(id) on delete cascade,
  position       integer not null default 0,
  part_number    text,
  description    text not null,
  unit           text not null default 'each',
  -- What their packing slip says, when it differs from what was counted.
  qty_expected   numeric(18,4) check (qty_expected is null or qty_expected >= 0),
  qty_received   numeric(18,4) not null check (qty_received > 0),
  qty_damaged    numeric(18,4) not null default 0,
  damage_note    text,
  qty_processed  numeric(18,4) not null default 0 check (qty_processed >= 0),
  qty_scrapped   numeric(18,4) not null default 0 check (qty_scrapped >= 0),
  qty_short      numeric(18,4) not null default 0 check (qty_short >= 0),
  qty_returned   numeric(18,4) not null default 0 check (qty_returned >= 0),
  qty_returned_unprocessed numeric(18,4) not null default 0 check (qty_returned_unprocessed >= 0 and qty_returned_unprocessed <= qty_returned),
  qty_invoiced   numeric(18,4) not null default 0 check (qty_invoiced >= 0),
  -- Its count in Inventory, owned by the customer; null where Inventory is off.
  location_id    text,
  stock_part_id  text,
  -- The job it is on, as the module that owns jobs names it, and where it is.
  job_kind       text,
  job_id         text,
  job_label      text,
  operation      text,
  -- What we charge for: the work, never the parts.
  service        text,
  unit_price     numeric(18,6) check (unit_price is null or unit_price >= 0),
  price_basis    text not null default 'piece' check (price_basis in ('piece', 'lot')),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  constraint customer_material_lines_damage_is_part_of_the_count check (qty_damaged >= 0 and qty_damaged <= qty_received),
  constraint customer_material_lines_never_leaves_more_than_came check (qty_returned + qty_scrapped + qty_short <= qty_received),
  constraint customer_material_lines_never_works_more_than_came check (qty_processed + qty_scrapped + qty_short + qty_returned_unprocessed <= qty_received),
  constraint customer_material_lines_never_returns_unworked_as_processed check (qty_returned - qty_returned_unprocessed <= qty_processed),
  constraint customer_material_lines_never_bills_unworked check (qty_invoiced <= qty_processed)
);
create index if not exists customer_material_lines_receipt_idx on customer_material_lines (receipt_id, position);
create index if not exists customer_material_lines_job_idx on customer_material_lines (job_kind, job_id) where job_id is not null;

create table if not exists customer_material_returns (
  id              uuid primary key default gen_random_uuid(),
  receipt_id      uuid not null references customer_material_receipts(id) on delete cascade,
  return_number   text not null unique,
  carrier         text,
  tracking_number text,
  returned_on     date not null,
  notes           text,
  -- The packing list as it went in the box.
  packing_list    jsonb not null,
  created_by      uuid,
  created_at      timestamptz not null default now()
);
create index if not exists customer_material_returns_receipt_idx on customer_material_returns (receipt_id, created_at);

create table if not exists customer_material_moves (
  id          uuid primary key default gen_random_uuid(),
  line_id     uuid not null references customer_material_lines(id) on delete cascade,
  kind        text not null check (kind in ('processed', 'scrapped', 'short', 'returned')),
  qty         numeric(18,4) not null check (qty > 0),
  qty_unprocessed numeric(18,4) not null default 0 check (qty_unprocessed >= 0 and qty_unprocessed <= qty),
  reason      text,
  operation   text,
  return_id   uuid references customer_material_returns(id) on delete cascade,
  -- A caller's own key (a floor report), so the same report twice counts once.
  report_key  text,
  -- Whether Inventory's count has followed: true at once for work that takes
  -- nothing off the shelf.
  stock_done  boolean not null default true,
  undone_at   timestamptz,
  by_user     uuid,
  at          timestamptz not null default now()
);
create index if not exists customer_material_moves_line_idx on customer_material_moves (line_id, at);
create unique index if not exists customer_material_moves_report_key on customer_material_moves (line_id, kind, report_key) where report_key is not null;
create index if not exists customer_material_moves_pending_idx on customer_material_moves (line_id) where not stock_done;

create table if not exists customer_material_invoices (
  id             uuid primary key default gen_random_uuid(),
  receipt_id     uuid not null references customer_material_receipts(id) on delete cascade,
  -- The lines and quantities billed, kept before Sales is asked, so a lost
  -- answer is asked again with the same reference instead of billed twice.
  lines          jsonb not null,
  sales_order_id text,
  created_by     uuid,
  created_at     timestamptz not null default now()
);
create index if not exists customer_material_invoices_receipt_idx on customer_material_invoices (receipt_id, created_at);
