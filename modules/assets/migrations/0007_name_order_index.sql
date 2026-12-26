-- A name-ordered list page read the whole table and sorted it (PERF-04): the list orders by
-- name collate cobblr_natural, id, and the index made for that exists only on inventory, purchases
-- and sales. This is the same index for assets (a collection is one instance of it, so the instance leads). Index only.
create index if not exists assets_assets_instance_name_natural on assets_assets (instance, name collate cobblr_natural, id);
