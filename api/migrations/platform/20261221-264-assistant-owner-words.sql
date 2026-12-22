-- One waiting change per person and request (#9996): an assistant that asked
-- twice to delete the same record left two cards, and answering one left the
-- other asking "Delete it?" about a record that was gone. The route now reuses
-- the open one; this closes the older twins already waiting and holds the rule
-- in the table, so no path can make a second. Additive: it only closes rows
-- that were waiting on the same request.
UPDATE ai_held_changes AS o
SET status = 'expired',
    outcome = 'Asked again; the newer request stands for it.',
    decided_at = now()
WHERE o.status = 'waiting'
  AND EXISTS (
    SELECT 1 FROM ai_held_changes AS n
    WHERE n.org_id = o.org_id AND n.user_id = o.user_id AND n.method = o.method AND n.path = o.path
      AND n.status = 'waiting'
      AND (n.created_at, n.id) > (o.created_at, o.id)
  );
CREATE UNIQUE INDEX IF NOT EXISTS ai_held_changes_one_waiting
  ON ai_held_changes (org_id, user_id, method, path)
  WHERE status = 'waiting';

-- The owner's other two switches beside "may start prints" (#9996, #9891): let
-- one assistant connection delete ONE record, or answer the camera-watch
-- question, on the owner's quoted words. Both off for every connection until
-- the owner turns them on. Additive, with a default.
ALTER TABLE assistant_start_switches ADD COLUMN IF NOT EXISTS may_delete_records boolean NOT NULL DEFAULT false;
ALTER TABLE assistant_start_switches ADD COLUMN IF NOT EXISTS may_answer_camera_watch boolean NOT NULL DEFAULT false;

-- A short-lived, single-use address an assistant can send one file to (#9972):
-- scoped to one person in one workspace, size-limited, expiring in minutes, so
-- a picture never has to ride through the model as tens of thousands of tokens.
-- Only a hash of the secret is kept. Additive: a new table.
CREATE TABLE IF NOT EXISTS upload_tickets (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL,
  user_id     uuid,
  token_hash  text NOT NULL UNIQUE,
  filename    text NOT NULL DEFAULT '',
  max_bytes   integer NOT NULL,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS upload_tickets_expiry ON upload_tickets (expires_at);
