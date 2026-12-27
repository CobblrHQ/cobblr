ALTER TABLE share_offers ADD COLUMN IF NOT EXISTS decision_intent jsonb;
ALTER TABLE vault_files ADD COLUMN IF NOT EXISTS delivery_key text, ADD COLUMN IF NOT EXISTS delivery_hash text;
CREATE UNIQUE INDEX IF NOT EXISTS vault_file_delivery_key ON vault_files (org_id, created_by, delivery_key) WHERE delivery_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS vault_delivery_receipts (
 org_id uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
 user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 delivery_key text NOT NULL,
 file_id uuid NOT NULL,
 PRIMARY KEY (org_id, user_id, delivery_key)
);
