-- What a delete kept of a saved view, so that its Undo can put back all of it:
-- the row and every row hanging off it, as they were.
create table core_views_removed (
  view_id    uuid primary key,
  view       jsonb not null,
  children   jsonb not null,
  removed_at timestamptz not null default now(),
  -- A bundle's removal: the snapshot whose revert brings this view back.
  removal    uuid
);
