-- A name-ordered list page read the whole table and sorted it (PERF-04): the list orders by
-- name collate cobblr_natural, id, and the index made for that exists only on inventory, purchases
-- and sales. This is the same index for builds. Index only.
create index if not exists builds_builds_name_natural on builds_builds (name collate cobblr_natural, id);
