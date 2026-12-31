-- What Cobblr can fill in on records already filed, waiting for a person's yes
-- (#10289). A row is one empty field of one record: the value found for it, or
-- none when nothing is offered now but something must be remembered (a value
-- somebody turned down, a field somebody cleared).
--
-- `code` is the product code the value was found by, null when this workspace
-- looked the item up by its name.
--
-- Additive (lint:migration-additive): two new tables, written by the check of
-- the workspace's own records and by a person's answer.
CREATE TABLE IF NOT EXISTS core_scan_missing_details (
  entity_id text NOT NULL,
  field text NOT NULL,
  entity_kind text NOT NULL,
  value jsonb,
  web jsonb,
  code text,
  turned_down jsonb NOT NULL DEFAULT '[]'::jsonb,
  hands_off boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (entity_id, field)
);
CREATE INDEX IF NOT EXISTS core_scan_missing_details_offered
  ON core_scan_missing_details (entity_kind, entity_id) WHERE value IS NOT NULL;

-- Records whose empty fields nobody has answered yet, looked up a few at a time
-- after the day's scans.
CREATE TABLE IF NOT EXISTS core_scan_missing_lookups (
  entity_id text PRIMARY KEY,
  entity_kind text NOT NULL,
  item_id uuid NOT NULL,
  due_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS core_scan_missing_lookups_due ON core_scan_missing_lookups (due_at);
