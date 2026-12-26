-- Lock each source row before reading its text, so edits and deletes serialize with the backfill.
with parts as materialized (select * from inventory_parts for update)
insert into inventory_parts_searchtext (part_id, body)
  select id, inventory_part_search_text(name, description, manufacturer, notes, serial_number, model_number, state, unit, metadata) from parts
  on conflict (part_id) do update set body = excluded.body;

