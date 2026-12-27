CREATE TABLE IF NOT EXISTS inventory_create_receipts (
  source text PRIMARY KEY,
  fields jsonb NOT NULL DEFAULT '{}'::jsonb,
  part_id uuid NOT NULL
);
