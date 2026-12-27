-- The shopping-list line each filament slot of a model put there ("PETG Black,
-- 120 g, for Wall hook"), so asking again replaces the line instead of adding a
-- second one. One row per record and filament slot.
create table if not exists digifab_model_shopping (
  source_id    text not null,
  slot         integer not null,
  list_item_id text not null,
  added_at     timestamptz not null default now(),
  primary key (source_id, slot)
);
