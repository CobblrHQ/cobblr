CREATE TABLE IF NOT EXISTS core_maintenance_document_intents (
 key text PRIMARY KEY,
 signature text NOT NULL,
 user_id uuid NOT NULL,
 payload jsonb NOT NULL,
 state text NOT NULL CHECK (state IN ('renewing', 'done', 'undoing', 'undone')),
 file_id uuid,
 filing jsonb
);
