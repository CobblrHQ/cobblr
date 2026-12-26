create index if not exists inventory_parts_searchtext_trgm_idx
  on inventory_parts_searchtext using gin (body gin_trgm_ops);
