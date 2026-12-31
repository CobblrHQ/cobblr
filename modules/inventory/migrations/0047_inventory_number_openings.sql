-- Comparison evidence stays separate from portable, versioned part fields.
create table if not exists inventory_number_openings (
  part_id uuid primary key references inventory_parts(id) on delete cascade,
  unit text not null,
  qty numeric not null,
  set_at timestamptz not null default now()
);
