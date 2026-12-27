ALTER TABLE digifab_firings ADD COLUMN IF NOT EXISTS finish_receipts jsonb NOT NULL DEFAULT '[]'::jsonb;
