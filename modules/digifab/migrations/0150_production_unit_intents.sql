CREATE TABLE IF NOT EXISTS digifab_test_unit_intents (
 request_key text PRIMARY KEY,
 input jsonb NOT NULL,
 serial text NOT NULL,
 name text NOT NULL,
 user_id uuid NOT NULL,
 delivered boolean NOT NULL DEFAULT false
);
