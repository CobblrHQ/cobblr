-- Deleting a part looks for its rows here by part_id; the key leads with
-- operation_id, so each delete read the whole table (DATA-26). Index only.
CREATE INDEX IF NOT EXISTS inventory_stock_operations_part_idx ON inventory_stock_operations (part_id);
