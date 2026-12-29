-- A module every workspace is born with (Scan, Search, ...) that a person turned
-- off. The org_modules row is deleted on switch-off, so the boot reconcile that
-- gives every workspace the default set found it missing and turned it back on
-- at the next restart. This remembers the choice; the reconcile and signup skip
-- what is listed, and switching the module on again clears the row.
-- Additive: a new table, nothing reads it unset.
CREATE TABLE IF NOT EXISTS org_modules_turned_off (
  org_id         uuid NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  module_name    text NOT NULL,
  turned_off_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, module_name)
);
